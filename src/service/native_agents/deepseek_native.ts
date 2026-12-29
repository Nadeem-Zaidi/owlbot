import { randomUUID } from "node:crypto";
import { NativeAgentRepository } from "../../repository/native_agent_repository";
import { fetchPageText } from "../../core/automations/web_page";
import { discoverMcpTools, McpPool } from "../agents/mcp_pool";
import { mcpToolName } from "../agents/agent_tools";
import { NativeBackend, NativeFeatures, NativeTool, NativeTurnEvent, NativeTurnOptions, envList, short } from "./native_types";
import { estimateTokens } from "../../llms/token_estimate";
import { chatResultSlots, pruneToolResults } from "../../llms/loop_context";
import { configuredHistoryTokens, loopBudget } from "../../core/context/budget";

// DeepSeek has models but no hosted agent platform, so its agents run in
// this server's loop: DeepSeek's OpenAI-compatible chat API with tools.
//
// What a DeepSeek agent can use:
//   code_sandbox → a file workspace per chat (list, read, write, edit,
//                  search, delete), stored in Postgres. No shell and no code
//                  execution: running untrusted code would need an isolated
//                  sandbox this server doesn't have.
//   web_search   → reading web pages by URL (DeepSeek has no search tool);
//                  every fetch goes through the private-address guard.
//   MCP servers, the knowledge base and HTTP/code functions → as for the
//                  other providers' agents.

const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";
const MAX_TOOL_STEPS = 25;            // model ↔ tool round trips per turn
const MAX_TOOL_OUTPUT = 30_000;       // characters handed back to the model
const MAX_HISTORY_CHARS = 120_000;    // earlier turns sent with each request
const MCP_TOOLS_TTL_MS = 5 * 60_000;

export const FILE_LIMITS = { maxFileBytes: 512 * 1024, maxFiles: 100, maxTotalBytes: 10 * 1024 * 1024 };
const MAX_PATH = 200;
const MAX_READ_CHARS = 50_000;
const MAX_GREP_MATCHES = 100;

type Fetch = typeof fetch;
type Files = Pick<NativeAgentRepository, "listFiles" | "readFile" | "writeFile" | "deleteFile">;

export type DeepSeekDeps = {
    apiKey: string;
    files: Files;
    baseUrl?: string;
    // On a user's own key: the models they picked for it.
    models?: string[];
    fetch?: Fetch;
    // Reads a public web page as text (guarded against private addresses).
    readPage?: (url: string) => Promise<{ url: string; text: string }>;
    mcp?: { list: (url: string) => Promise<{ name: string; description: string; inputSchema: Record<string, unknown> }[]>; call: (url: string, tool: string, args: Record<string, unknown>) => Promise<string> };
};

// One tool the model can call during a turn.
type LoopTool = { name: string; description: string; parameters: Record<string, unknown>; run: (args: Record<string, unknown>) => Promise<string> };

export class DeepSeekNativeBackend implements NativeBackend {
    readonly provider = "deepseek" as const;
    readonly label = "DeepSeek";
    readonly features: NativeFeatures = { web: "fetch", sandbox: "files", browser: false, import: false, attachments: false, outputFiles: false };
    readonly hostsSessions = false;
    private fetchImpl: Fetch;
    private baseUrl: string;
    private mcpTools = new Map<string, { at: number; tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] }>();
    private mcp: NonNullable<DeepSeekDeps["mcp"]>;

    constructor(private deps: DeepSeekDeps) {
        this.fetchImpl = deps.fetch ?? fetch;
        this.baseUrl = (deps.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
        if (deps.mcp) this.mcp = deps.mcp;
        else {
            const pool = new McpPool();
            this.mcp = { list: async (url) => (await discoverMcpTools({ url })).map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema ?? { type: "object", properties: {} } })), call: (url, tool, args) => pool.callTool(`deepseek:${url}`, { url }, tool, args) };
        }
    }

    models(): string[] {
        if (this.deps.models?.length) return this.deps.models;
        return envList("DEEPSEEK_NATIVE_AGENT_MODELS", envList("DEEPSEEK_MODELS", ["deepseek-flash", "deepseek-v4-pro"]));
    }

    // Nothing is stored at DeepSeek: the agent lives only in our database.
    async createAgent() { return { remoteId: `local_${randomUUID()}`, version: null }; }
    async updateAgent() { return { version: null }; }
    async removeAgent() {}
    async removeSession() {} // files go with the chat (ON DELETE CASCADE)

    async *runTurn(o: NativeTurnOptions): AsyncGenerator<NativeTurnEvent> {
        const tools = await this.toolsFor(o);
        const byName = new Map(tools.map((t) => [t.name, t]));
        const messages: any[] = [{ role: "system", content: systemPrompt(o) }, ...trimHistory(o.history ?? []), { role: "user", content: o.text }];

        // Long tool loops stay inside the model's context (loop_context.ts).
        const loopLimit = loopBudget(o.spec.model, configuredHistoryTokens());
        for (let step = 0; step < MAX_TOOL_STEPS; step++) {
            pruneToolResults(messages, chatResultSlots, { limit: loopLimit });
            let res: Response;
            const body = {
                model: o.spec.model,
                messages,
                stream: true,
                stream_options: { include_usage: true },
                ...(tools.length ? { tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {}),
            };
            try {
                res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.deps.apiKey}` },
                    body: JSON.stringify(body),
                    signal: o.signal,
                });
            } catch (err) {
                if (o.signal.aborted) return;
                yield { type: "error", message: `DeepSeek couldn't be reached: ${err instanceof Error ? err.message : String(err)}` };
                return;
            }
            if (!res.ok || !res.body) {
                const detail = (await res.text().catch(() => "")).slice(0, 300);
                yield { type: "error", message: `DeepSeek answered ${res.status}${detail ? `: ${detail}` : ""}` };
                return;
            }

            let text = "";
            const calls: { id: string; name: string; args: string }[] = [];
            // For an estimate when the call is billed but reports no usage (Stop, broken stream).
            let written = 0;
            let reported = false;
            let broke: unknown = null;
            try {
                for await (const chunk of sseChunks(res.body)) {
                    const choice = chunk.choices?.[0];
                    const delta = choice?.delta ?? {};
                    const reasoning = delta.reasoning_content;
                    if (typeof reasoning === "string") written += reasoning.length;
                    if (typeof delta.content === "string") written += delta.content.length;
                    for (const tc of delta.tool_calls ?? []) written += String(tc.function?.arguments ?? "").length;
                    if (typeof delta.content === "string" && delta.content) {
                        text += delta.content;
                        yield { type: "text", text: delta.content };
                    }
                    for (const tc of delta.tool_calls ?? []) {
                        const i = Number(tc.index ?? calls.length);
                        calls[i] ??= { id: "", name: "", args: "" };
                        if (tc.id) calls[i].id = tc.id;
                        if (tc.function?.name) calls[i].name += tc.function.name;
                        if (tc.function?.arguments) calls[i].args += tc.function.arguments;
                    }
                    if (chunk.usage) {
                        reported = true;
                        const hit = Number(chunk.usage.prompt_cache_hit_tokens ?? 0);
                        yield {
                            type: "usage",
                            model: o.spec.model,
                            usage: { input_tokens: Math.max(0, Number(chunk.usage.prompt_tokens ?? 0) - hit), output_tokens: Number(chunk.usage.completion_tokens ?? 0), cache_read_tokens: hit },
                        };
                    }
                }
            } catch (err) {
                broke = err;
            }
            if (!reported && (o.signal.aborted || written > 0 || !broke)) {
                yield { type: "usage", model: o.spec.model, estimated: true, usage: { input_tokens: estimateTokens(body), output_tokens: Math.ceil(written / 4) } };
            }
            if (o.signal.aborted) return;
            if (broke) {
                yield { type: "error", message: `DeepSeek's reply broke off: ${broke instanceof Error ? broke.message : String(broke)}` };
                return;
            }

            const made = calls.filter(Boolean).map((c) => ({ ...c, id: c.id || `call_${randomUUID()}` }));
            if (!made.length) return;
            messages.push({ role: "assistant", content: text || null, tool_calls: made.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args || "{}" } })) });

            for (const c of made) {
                let args: Record<string, unknown> = {};
                let output: string;
                let isError = false;
                try {
                    const parsed = c.args ? JSON.parse(c.args) : {};
                    args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
                } catch {
                    args = {};
                }
                yield { type: "tool_start", id: c.id, name: c.name, input: args };
                try {
                    const tool = byName.get(c.name);
                    if (!tool) throw new Error(`Unknown tool "${c.name}"`);
                    output = await tool.run(args);
                } catch (err) {
                    output = err instanceof Error ? err.message : String(err);
                    isError = true;
                }
                if (output.length > MAX_TOOL_OUTPUT) output = `${output.slice(0, MAX_TOOL_OUTPUT)}\n…[truncated]`;
                messages.push({ role: "tool", tool_call_id: c.id, content: isError ? `Error: ${output}` : output });
                yield { type: "tool_end", id: c.id, name: c.name, output: short(output), isError };
                if (o.signal.aborted) return;
            }
        }
        yield { type: "error", message: `The agent used tools ${MAX_TOOL_STEPS} times without finishing, so it was stopped.` };
    }

    private async toolsFor(o: NativeTurnOptions): Promise<LoopTool[]> {
        const tools: LoopTool[] = o.tools.map((t: NativeTool) => ({ name: t.name, description: t.description, parameters: t.parameters, run: t.run }));
        if (o.spec.code_sandbox) tools.push(...fileTools(this.deps.files, o.chatSessionId));
        if (o.spec.web_search) tools.push(webTool(this.deps.readPage ?? fetchPageText));
        // Servers are asked together; their tools keep the servers' order.
        const listed = await Promise.all(o.spec.mcp_servers.map((s) => this.listMcp(s.url).catch((err) => {
            console.warn(`[deepseek] MCP server "${s.name}" unavailable: ${err instanceof Error ? err.message : err}`);
            return [];
        })));
        o.spec.mcp_servers.forEach((s, i) => {
            for (const t of listed[i]) {
                tools.push({
                    name: mcpToolName(s.name, t.name),
                    description: `[${s.name}] ${t.description}`.slice(0, 1000),
                    parameters: t.inputSchema ?? { type: "object", properties: {} },
                    run: (args) => this.mcp.call(s.url, t.name, args),
                });
            }
        });
        return tools;
    }

    private async listMcp(url: string) {
        const cached = this.mcpTools.get(url);
        if (cached && Date.now() - cached.at < MCP_TOOLS_TTL_MS) return cached.tools;
        const tools = await this.mcp.list(url);
        this.mcpTools.set(url, { at: Date.now(), tools });
        return tools;
    }
}

function systemPrompt(o: NativeTurnOptions): string {
    const parts = [o.spec.instructions?.trim() || "You are a helpful assistant."];
    if (o.spec.code_sandbox) parts.push("You have a file workspace for this chat: use list_files, read_file, write_file, edit_file, search_files and delete_file. Files stay for the rest of the chat. You cannot run code or shell commands.");
    if (o.spec.web_search) parts.push("You can read a public web page with read_web_page when you know its URL. You cannot search the web.");
    return parts.join("\n\n");
}

// The most recent turns that fit, oldest first.
function trimHistory(history: { role: "user" | "assistant"; text: string }[]) {
    const kept: { role: "user" | "assistant"; content: string }[] = [];
    let total = 0;
    for (let i = history.length - 1; i >= 0; i--) {
        total += history[i].text.length;
        if (total > MAX_HISTORY_CHARS) break;
        kept.unshift({ role: history[i].role, content: history[i].text });
    }
    while (kept.length && kept[0].role !== "user") kept.shift();
    return kept;
}

// ── file workspace ──

// "notes/plan.md" style paths: relative, no "..", no empty or dot segments.
export function cleanPath(raw: unknown): string {
    const p = String(raw ?? "").trim().replace(/^\.\//, "");
    if (!p) throw new Error("Give a file path, e.g. notes/plan.md");
    if (p.length > MAX_PATH) throw new Error(`Paths can be at most ${MAX_PATH} characters`);
    if (!/^[A-Za-z0-9._ \-/]+$/.test(p)) throw new Error("Use only letters, digits, spaces, . _ - and / in file paths");
    if (p.startsWith("/") || p.endsWith("/") || p.split("/").some((seg) => !seg.trim() || seg === "." || seg === "..")) {
        throw new Error(`"${p}" isn't a valid relative path`);
    }
    return p;
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required });

export function fileTools(files: Files, sessionId: string): LoopTool[] {
    const write = async (path: string, content: string) => {
        if (bytes(content) > FILE_LIMITS.maxFileBytes) throw new Error(`Files can be at most ${FILE_LIMITS.maxFileBytes / 1024} KB`);
        const r = await files.writeFile(sessionId, path, content, FILE_LIMITS);
        if (r === "too_many_files") throw new Error(`This chat already has ${FILE_LIMITS.maxFiles} files — delete some first`);
        if (r === "too_large") throw new Error(`This chat's files would pass ${FILE_LIMITS.maxTotalBytes / 1024 / 1024} MB — delete some first`);
    };
    const existing = async (path: string) => {
        const content = await files.readFile(sessionId, path);
        if (content === null) throw new Error(`No file "${path}" — use list_files to see what exists`);
        return content;
    };
    return [
        {
            name: "list_files",
            description: "List the files in this chat's workspace, with their sizes.",
            parameters: obj({}, []),
            run: async () => {
                const list = await files.listFiles(sessionId);
                return list.length ? list.map((f) => `${f.path} (${f.size} bytes)`).join("\n") : "The workspace is empty.";
            },
        },
        {
            name: "read_file",
            description: "Read a file. Optionally give start_line and line_count (1-based) to read part of a long file.",
            parameters: obj({ path: { type: "string" }, start_line: { type: "integer", minimum: 1 }, line_count: { type: "integer", minimum: 1 } }, ["path"]),
            run: async (a) => {
                const content = await existing(cleanPath(a.path));
                const lines = content.split("\n");
                const start = Math.max(1, Math.floor(Number(a.start_line) || 1));
                const count = Math.max(1, Math.floor(Number(a.line_count) || lines.length));
                const part = lines.slice(start - 1, start - 1 + count).map((l, i) => `${start + i}\t${l}`).join("\n");
                return part.length > MAX_READ_CHARS ? `${part.slice(0, MAX_READ_CHARS)}\n…[truncated — read a smaller range]` : part || "(empty file)";
            },
        },
        {
            name: "write_file",
            description: "Create a file, or replace a file's whole content.",
            parameters: obj({ path: { type: "string" }, content: { type: "string" } }, ["path", "content"]),
            run: async (a) => {
                const path = cleanPath(a.path);
                await write(path, typeof a.content === "string" ? a.content : String(a.content ?? ""));
                return `Wrote ${path}`;
            },
        },
        {
            name: "edit_file",
            description: "Replace one exact piece of text in a file. old_text must appear exactly once.",
            parameters: obj({ path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, ["path", "old_text", "new_text"]),
            run: async (a) => {
                const path = cleanPath(a.path);
                const content = await existing(path);
                const oldText = String(a.old_text ?? "");
                if (!oldText) throw new Error("old_text can't be empty");
                const n = content.split(oldText).length - 1;
                if (n !== 1) throw new Error(n === 0 ? "old_text wasn't found in the file" : `old_text appears ${n} times — include more surrounding text`);
                await write(path, content.replace(oldText, () => String(a.new_text ?? "")));
                return `Edited ${path}`;
            },
        },
        {
            name: "search_files",
            description: "Find lines containing some text (case-insensitive) across the workspace, optionally in one file.",
            parameters: obj({ text: { type: "string" }, path: { type: "string" } }, ["text"]),
            run: async (a) => {
                const needle = String(a.text ?? "").toLowerCase();
                if (!needle) throw new Error("Give the text to search for");
                const paths = a.path ? [cleanPath(a.path)] : (await files.listFiles(sessionId)).map((f) => f.path);
                const hits: string[] = [];
                const contents = await Promise.all(paths.map((p) => files.readFile(sessionId, p)));
                for (const [n, p] of paths.entries()) {
                    (contents[n] ?? "").split("\n").forEach((line, i) => {
                        if (hits.length < MAX_GREP_MATCHES && line.toLowerCase().includes(needle)) hits.push(`${p}:${i + 1}: ${line.slice(0, 300)}`);
                    });
                    if (hits.length >= MAX_GREP_MATCHES) break;
                }
                return hits.length ? hits.join("\n") + (hits.length >= MAX_GREP_MATCHES ? `\n…(first ${MAX_GREP_MATCHES} matches)` : "") : "No matches.";
            },
        },
        {
            name: "delete_file",
            description: "Delete a file from the workspace.",
            parameters: obj({ path: { type: "string" } }, ["path"]),
            run: async (a) => {
                const path = cleanPath(a.path);
                if (!(await files.deleteFile(sessionId, path))) throw new Error(`No file "${path}"`);
                return `Deleted ${path}`;
            },
        },
    ];
}

function webTool(readPage: (url: string) => Promise<{ url: string; text: string }>): LoopTool {
    return {
        name: "read_web_page",
        description: "Read a public web page as plain text. Give the full URL (https://…).",
        parameters: obj({ url: { type: "string" } }, ["url"]),
        run: async (a) => {
            const page = await readPage(String(a.url ?? ""));
            return `${page.url}\n\n${page.text}`;
        },
    };
}

// Server-sent events from the chat API, one parsed JSON chunk at a time.
async function* sseChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        while (true) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
            let nl: number;
            while ((nl = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (!line.startsWith("data:")) continue;
                const data = line.slice(5).trim();
                if (data === "[DONE]") return;
                try { yield JSON.parse(data); } catch { /* keep-alive or partial noise */ }
            }
            if (done) return;
        }
    } finally {
        reader.cancel().catch(() => {});
    }
}
