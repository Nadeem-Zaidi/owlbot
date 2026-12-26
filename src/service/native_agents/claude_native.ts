import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { NativeAgentRepository } from "../../repository/native_agent_repository";
import { ImportedAgent, NativeAgentSpec, NativeAttachment, NativeBackend, NativeFeatures, NativeTool, NativeTurnEvent, NativeTurnOptions, OUTPUT_LIMITS, envList, outputsHint, safeName, short } from "./native_types";

const ENV_STATE_KEY = "anthropic_environment_id";
// On a user's own key the environment lives in their account: one per key,
// and a new one if the key is replaced by one from another account.
export const ownKeyEnvStateKey = (keyId: string, apiKey: string) =>
    `${ENV_STATE_KEY}:key:${keyId}:${createHash("sha256").update(apiKey).digest("hex").slice(0, 12)}`;
const ENV_NAME = "owlbot-native-agents";
const SANDBOX_TOOLS = ["bash", "read", "write", "edit", "glob", "grep"] as const;
const WEB_TOOLS = ["web_search", "web_fetch"] as const;
// Managed Agents: files written here are kept and listed per session.
const OUTPUTS_DIR = "/mnt/session/outputs/";
// Mounted files land under /mnt/session/uploads/ + mount_path.
const INPUTS_MOUNT = "/inputs/";
const FILES_BETA = "managed-agents-2026-04-01";

// Claude Managed Agents: Anthropic stores the agent (versioned), runs the
// agent loop, and hosts a per-session container for bash/files/code.
export class ClaudeNativeBackend implements NativeBackend {
    readonly provider = "anthropic" as const;
    readonly label = "Claude";
    readonly features: NativeFeatures = { web: "search", sandbox: "container", browser: false, import: true, attachments: true, outputFiles: true };
    readonly hostsSessions = true;
    private client: Anthropic;
    private envId: Promise<string> | null = null;

    constructor(apiKey: string, private repo: NativeAgentRepository, private stateKey = ENV_STATE_KEY) {
        this.client = new Anthropic({ apiKey });
    }

    models(): string[] {
        return envList("ANTHROPIC_NATIVE_AGENT_MODELS", ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5"]);
    }

    private agentBody(spec: NativeAgentSpec, tools: NativeTool[]) {
        const toolset: any[] = [];
        if (spec.code_sandbox || spec.web_search) {
            toolset.push({
                type: "agent_toolset_20260401",
                default_config: { enabled: false },
                configs: [
                    ...SANDBOX_TOOLS.map((name) => ({ name, enabled: spec.code_sandbox })),
                    ...WEB_TOOLS.map((name) => ({ name, enabled: spec.web_search })),
                ],
            });
        }
        for (const s of spec.mcp_servers) {
            // MCP tools default to always_ask; this app has no approval UI, so
            // they run like the MCP tools on regular agents do.
            toolset.push({ type: "mcp_toolset", mcp_server_name: s.name, default_config: { permission_policy: { type: "always_allow" } } });
        }
        for (const t of tools) {
            toolset.push({ type: "custom", name: t.name, description: t.description, input_schema: t.parameters });
        }
        return {
            name: spec.name,
            model: spec.model,
            system: spec.instructions || null,
            description: spec.description || null,
            tools: toolset,
            mcp_servers: spec.mcp_servers.map((s) => ({ type: "url" as const, name: s.name, url: s.url })),
            metadata: { app: "owlbot" },
        };
    }

    async createAgent(spec: NativeAgentSpec, tools: NativeTool[]) {
        const agent = await this.client.beta.agents.create(this.agentBody(spec, tools) as any);
        return { remoteId: agent.id, version: agent.version ?? null };
    }

    // Each update is a new immutable version; new chats use the latest.
    async updateAgent(remoteId: string, spec: NativeAgentSpec, tools: NativeTool[]) {
        const agent = await this.client.beta.agents.update(remoteId, this.agentBody(spec, tools) as any);
        return { version: agent.version ?? null };
    }

    async removeAgent(remoteId: string) {
        // Archive is the only terminal state Managed Agents has; it's what the
        // user asked for when they delete the agent here.
        await this.client.beta.agents.archive(remoteId);
    }

    async removeSession(remoteSessionId: string) {
        await this.client.beta.sessions.delete(remoteSessionId);
    }

    // An agent made in the Claude Console. Its tools stay as defined there.
    async importAgent(remoteId: string): Promise<ImportedAgent> {
        const a = await this.client.beta.agents.retrieve(remoteId);
        const toolset = (a.tools ?? []).find((t: any) => t.type === "agent_toolset_20260401") as any;
        const enabled = (name: string) => {
            if (!toolset) return false;
            const c = (toolset.configs ?? []).find((x: any) => x.name === name);
            return c ? c.enabled !== false : toolset.default_config?.enabled !== false;
        };
        return {
            remoteId: a.id,
            version: a.version ?? null,
            name: a.name,
            description: a.description ?? "",
            instructions: a.system ?? "",
            model: typeof a.model === "string" ? a.model : String((a.model as any)?.id ?? ""),
            web_search: WEB_TOOLS.some(enabled),
            code_sandbox: SANDBOX_TOOLS.some(enabled),
            browser: false,
            mcp_servers: (a.mcp_servers ?? []).map((s) => ({ name: s.name, url: s.url })),
            metadata: a.metadata ?? {},
            archived: !!a.archived_at,
        };
    }

    // One shared cloud environment for every native Claude agent on this
    // server's account (or on one user key).
    private environment(): Promise<string> {
        this.envId ??= (async () => {
            const saved = await this.repo.getState(this.stateKey);
            if (saved) return saved;
            let id: string | null = null;
            try {
                const env = await this.client.beta.environments.create({
                    name: ENV_NAME,
                    config: { type: "cloud", networking: { type: "limited", allow_package_managers: true, allow_mcp_servers: true } },
                } as any);
                id = env.id;
            } catch (err) {
                if (!(err instanceof Anthropic.ConflictError)) throw err;
                // Already created by an earlier run (names are unique): reuse it.
                for await (const env of this.client.beta.environments.list()) {
                    if ((env as any).name === ENV_NAME && !(env as any).archived_at) { id = env.id; break; }
                }
                if (!id) throw err;
            }
            await this.repo.setState(this.stateKey, id);
            return id;
        })().catch((err) => { this.envId = null; throw err; });
        return this.envId;
    }

    async *runTurn(o: NativeTurnOptions): AsyncGenerator<NativeTurnEvent> {
        let sessionId = o.remoteSessionId;
        const newSession = !sessionId;
        if (!sessionId) {
            const session = await this.client.beta.sessions.create({
                agent: o.remoteAgentId, // latest version
                environment_id: await this.environment(),
                title: o.title.slice(0, 200),
            });
            sessionId = session.id;
            await o.onSession(sessionId);
        }
        const sid = sessionId;
        const toolsByName = new Map(o.tools.map((t) => [t.name, t]));
        const toolNames = new Map<string, string>();
        const preview = new Map<string, string>(); // event id → text already streamed

        // Stream first, then send, so no early event is missed.
        const stream = await this.client.beta.sessions.events.stream(sid, { event_deltas: ["agent.message"] });
        const onAbort = () => {
            void this.client.beta.sessions.events.send(sid, { events: [{ type: "user.interrupt" }] }).catch(() => {});
            stream.controller.abort();
        };
        o.signal.addEventListener("abort", onAbort, { once: true });
        const turnStarted = Date.now();
        let wroteFiles = false;
        let finished = false;
        try {
            const content = await this.messageContent(sid, o, newSession);
            await this.client.beta.sessions.events.send(sid, { events: [{ type: "user.message", content } as any] });

            for await (const ev of stream as AsyncIterable<any>) {
                switch (ev.type) {
                    case "event_delta": {
                        const text = ev.delta?.content?.type === "text" ? String(ev.delta.content.text ?? "") : "";
                        if (text) {
                            preview.set(ev.event_id, (preview.get(ev.event_id) ?? "") + text);
                            yield { type: "text", text };
                        }
                        break;
                    }
                    case "agent.message": {
                        // The buffered message is authoritative; send whatever the
                        // live preview missed (deltas are best-effort).
                        const full = (ev.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
                        const seen = preview.get(ev.id) ?? "";
                        if (full.startsWith(seen) && full.length > seen.length) yield { type: "text", text: full.slice(seen.length) };
                        else if (!seen && full) yield { type: "text", text: full };
                        preview.delete(ev.id);
                        break;
                    }
                    case "agent.tool_use":
                    case "agent.mcp_tool_use":
                        toolNames.set(ev.id, ev.name);
                        if (ev.name === "write" || ev.name === "edit" || ev.name === "bash") wroteFiles = true;
                        yield { type: "tool_start", id: ev.id, name: ev.type === "agent.mcp_tool_use" ? `${ev.mcp_server_name ?? "mcp"}: ${ev.name}` : ev.name, input: ev.input };
                        break;
                    case "agent.tool_result":
                    case "agent.mcp_tool_result": {
                        const useId = ev.tool_use_id ?? ev.mcp_tool_use_id;
                        yield { type: "tool_end", id: useId, name: toolNames.get(useId) ?? "tool", output: short(contentText(ev.content)), isError: !!ev.is_error };
                        break;
                    }
                    case "agent.custom_tool_use": {
                        yield { type: "tool_start", id: ev.id, name: ev.name, input: ev.input };
                        const tool = toolsByName.get(ev.name);
                        let output: string;
                        let isError = false;
                        try {
                            if (!tool) throw new Error(`Unknown tool "${ev.name}"`);
                            output = await tool.run(ev.input ?? {});
                        } catch (err) {
                            output = err instanceof Error ? err.message : String(err);
                            isError = true;
                        }
                        await this.client.beta.sessions.events.send(sid, {
                            events: [{ type: "user.custom_tool_result", custom_tool_use_id: ev.id, content: [{ type: "text", text: output }], ...(isError ? { is_error: true } : {}) } as any],
                        });
                        yield { type: "tool_end", id: ev.id, name: ev.name, output: short(output), isError };
                        break;
                    }
                    case "span.model_request_end": {
                        const u = ev.model_usage ?? {};
                        yield {
                            type: "usage",
                            model: o.spec.model,
                            usage: {
                                input_tokens: u.input_tokens ?? 0,
                                output_tokens: u.output_tokens ?? 0,
                                cache_read_tokens: u.cache_read_input_tokens ?? 0,
                                cache_write_tokens: u.cache_creation_input_tokens ?? 0,
                            },
                        };
                        break;
                    }
                    case "session.error":
                        if (ev.error?.retry_status?.type === "retrying") break; // Claude retries this itself
                        yield { type: "error", message: ev.error?.message ?? "Claude reported an error" };
                        break;
                    case "session.status_idle": {
                        const reason = ev.stop_reason?.type;
                        if (reason === "requires_action") break; // waiting on a tool result we're sending
                        if (reason === "retries_exhausted") yield { type: "error", message: "Claude couldn't finish this turn (retries exhausted)." };
                        if (reason === "budget_reached") yield { type: "error", message: "This session reached its spending limit." };
                        finished = true;
                        break;
                    }
                    case "session.status_terminated":
                        finished = true;
                        break;
                }
                if (finished) break;
            }
        } finally {
            o.signal.removeEventListener("abort", onAbort);
            stream.controller.abort();
        }
        // Files the agent saved for the user during this turn.
        if (finished && wroteFiles && o.spec.code_sandbox && !o.signal.aborted) yield* this.outputFiles(sid, turnStarted);
    }

    // The user's text plus their attachments: images and PDFs go in the
    // message itself; other files are mounted in the session's container.
    private async messageContent(sid: string, o: NativeTurnOptions, newSession: boolean): Promise<any[]> {
        const blocks: any[] = [];
        const notes: string[] = [];
        for (const a of o.attachments ?? []) {
            if (a.kind === "image" && /^image\/(png|jpe?g|gif|webp)$/.test(a.mime)) {
                blocks.push({ type: "image", source: { type: "base64", media_type: a.mime === "image/jpg" ? "image/jpeg" : a.mime, data: a.data.toString("base64") } });
                continue;
            }
            if (a.mime === "application/pdf") {
                blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: a.data.toString("base64") }, title: a.filename });
            }
            if (!o.spec.code_sandbox) {
                if (a.mime !== "application/pdf") notes.push(`[Attached file "${a.filename}" — turn on the agent's code sandbox so it can open files like this]`);
                continue;
            }
            const path = await this.mount(sid, a).catch((e) => {
                console.warn(`[claude-native] couldn't add ${a.filename} to the session:`, e?.message ?? e);
                return null;
            });
            notes.push(path ? `[Attached file "${a.filename}" is at ${path}]` : `[Attached file "${a.filename}" couldn't be added to the sandbox]`);
        }
        const text = [o.text, ...notes, ...(newSession && o.spec.code_sandbox ? [outputsHint(OUTPUTS_DIR)] : [])].filter(Boolean).join("\n\n");
        blocks.push({ type: "text", text: text || "(see the attached files)" });
        return blocks;
    }

    private async mount(sid: string, a: NativeAttachment): Promise<string> {
        const name = safeName(a.filename);
        const uploaded = await this.client.beta.files.upload({ file: await toFile(a.data, name, { type: a.mime }) });
        const mountPath = `${INPUTS_MOUNT}${Date.now().toString(36)}-${name}`;
        await this.client.beta.sessions.resources.add(sid, { type: "file", file_id: uploaded.id, mount_path: mountPath });
        // The session keeps its own copy; the upload itself isn't needed any more.
        void this.client.beta.files.delete(uploaded.id).catch(() => {});
        return `/mnt/session/uploads${mountPath}`;
    }

    // Lists the session's outputs made since the turn began (indexing can
    // lag a few seconds behind the end of the turn, so look twice).
    private async *outputFiles(sid: string, since: number): AsyncGenerator<NativeTurnEvent> {
        let found: any[] = [];
        for (let attempt = 0; attempt < 3 && !found.length; attempt++) {
            if (attempt) await new Promise((r) => setTimeout(r, 1500));
            try {
                found = [];
                for await (const f of this.client.beta.files.list({ scope_id: sid, betas: [FILES_BETA] } as any) as AsyncIterable<any>) {
                    if (f.downloadable && new Date(f.created_at).getTime() >= since - 5000) found.push(f);
                    if (found.length >= OUTPUT_LIMITS.maxFiles) break;
                }
            } catch (err: any) {
                console.warn("[claude-native] couldn't list session outputs:", err?.message ?? err);
                return;
            }
        }
        for (const f of found) {
            if ((f.size_bytes ?? 0) > OUTPUT_LIMITS.maxBytes) {
                yield { type: "error", message: `"${f.filename}" is too large to download here (over ${OUTPUT_LIMITS.maxBytes / 1024 / 1024} MB).` };
                continue;
            }
            try {
                const res = await this.client.beta.files.download(f.id);
                const data = Buffer.from(await res.arrayBuffer());
                yield { type: "file", filename: String(f.filename ?? "file").split("/").pop() || "file", mime: f.mime_type || "application/octet-stream", data };
            } catch (err: any) {
                console.warn(`[claude-native] couldn't download ${f.id}:`, err?.message ?? err);
            }
        }
    }
}

function contentText(content: unknown): string {
    if (!Array.isArray(content)) return typeof content === "string" ? content : "";
    return content.map((b: any) => (b?.type === "text" ? b.text : "")).join("");
}

