// Owl Bot SDK: call your Owl Bot models and agents from any JavaScript or
// TypeScript code (Node 18+, Deno, Bun, browsers, edge functions).
//
//   import owl from "owlbot-sdk";
//   const r = await owl.call({ apiKey: "sk-owl-…", model: "claude-opus-5-5", input: "Hello" });
//   console.log(r.text);
//
// Or keep the settings in a client:
//   const client = new Owl({ apiKey: "sk-owl-…", baseUrl: "https://your-owlbot-server" });
//   await client.agents.run({ agent: "agent-id", input: "Find 5 budget laptops" });
//
// Calls run as the key's owner, like their chats in the app: their App / My
// key choice decides which models are available and who pays.

export type ClientOptions = {
    // An sk-owl-… key (Owl Bot → Developer API). Default: OWLBOT_API_KEY.
    apiKey?: string;
    // Your Owl Bot server, e.g. "https://owlbot.example.com". Default:
    // OWLBOT_BASE_URL, else http://localhost:3000.
    baseUrl?: string;
    // Milliseconds before a request is given up (default 10 minutes; agents can take a while).
    timeout?: number;
    fetch?: typeof fetch;
};

// Per call: any client option can be overridden.
type PerCall = Pick<ClientOptions, "apiKey" | "baseUrl" | "timeout"> & { signal?: AbortSignal };

// A message: plain text, or text and images.
export type InputPart =
    | { type: "text"; text: string }
    | { type: "image"; data: string; media_type?: "image/png" | "image/jpeg" | "image/gif" | "image/webp" } // base64
    | { type: "image_url"; url: string };                                                                   // https only
export type Input = string | InputPart[];

// A tool that runs on YOUR machine: the model asks for it, the SDK runs `run`
// and sends the result back (calls with tools always stream underneath).
//   tools: { read_file: { description: "…", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, run: ({ path }) => fs.readFile(path, "utf8") } }
export type JsonSchemaObject = { type: "object"; properties?: Record<string, unknown>; required?: string[] };
export type LocalTool = {
    description: string;
    parameters?: JsonSchemaObject;
    // Safe to run at the same time as other parallel tools (no side effects, no prompts).
    parallel?: boolean;
    // What it returns goes to the model (text or anything JSON). Throw to report an error to the model.
    run(args: any, ctx: { callId: string; signal?: AbortSignal }): unknown | Promise<unknown>;
};
export type LocalTools = Record<string, LocalTool>;

// The budget for one answer. Default: 12 rounds of tool calls (or the agent's own limits).
export type Limits = {
    // Model requests that call tools, 1–200.
    maxRounds?: number;
    // Minutes, 1–180.
    maxMinutes?: number;
};

export type CallOptions = PerCall & {
    input: Input;
    // A model id from models.list(), e.g. "gpt-5.1" or "claude-opus-5-5". Default: your default model.
    model?: string;
    // Only needed when the same model is on more than one source (e.g. "anthropic" vs one of your keys).
    provider?: string;
    // Extra instructions for the model (a system prompt).
    instructions?: string;
    // Continue an earlier conversation (from a previous result).
    conversationId?: string;
    // Tools the model may call, run here by the SDK.
    tools?: LocalTools;
    limits?: Limits;
};

export type AgentRunOptions = PerCall & {
    // The agent's id, from agents.list() or the agent's page in Owl Bot.
    agent: string;
    input: Input;
    conversationId?: string;
    // Tools the agent may call on top of its own, run here by the SDK (not for provider agents).
    tools?: LocalTools;
    limits?: Limits;
};

export type GeneratedFile = { id: string; filename: string; kind: string; size: number };

export type Usage = {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    requests?: number;
    model?: string;
    provider?: string;
    byok?: boolean;
    [k: string]: unknown;
};

export type Result = {
    text: string;
    conversationId: string;
    model: string;
    files: GeneratedFile[];
    usage: Usage | null;
};

export type StreamEvent =
    | { type: "start"; conversationId: string }
    | { type: "text"; delta: string }
    | { type: "tool"; id: string; name: string | null; status: "started" | "done" }
    | { type: "file"; file: GeneratedFile }
    // One of your `tools` was called; the SDK runs it and answers by itself.
    | { type: "tool_call"; id: string; name: string; arguments: Record<string, unknown> }
    | { type: "done"; result: Result };

export type ModelInfo = { model: string; provider: string; provider_label: string; source: "app" | "own_key" };
export type ModelList = { default: { provider: string; model: string | null } | null; problem: string | null; models: ModelInfo[] };
export type AgentInfo = {
    id: string;
    type: "agent" | "provider_agent";
    name: string;
    icon: string;
    description: string;
    model: string | null;
    provider: string | null;
    // false: a provider agent whose provider is switched off in Owl Bot.
    available: boolean;
};

// History of your SDK conversations (conversations.list / get / export).
export type HistoryFilter = {
    // Only one agent's conversations (its id).
    agent?: string;
    // Only conversations started with one API key (the key's id from the Developer API page, not the key itself).
    keyId?: string;
    // Only conversations active in this window (a Date or an ISO date).
    since?: Date | string;
    until?: Date | string;
};
export type ConversationSummary = {
    id: string;
    title: string;
    agent: { id: string; type: "agent" | "provider_agent"; name: string | null } | null;
    api_key_id: string | null;
    created_at: string;
    updated_at: string;
};
export type TranscriptMessage = {
    role: "user" | "assistant" | "tool";
    text: string;
    created_at: string | null;
    model?: string;
    usage?: Usage;
    tool?: { name: string; arguments?: unknown; output?: unknown };
    files?: GeneratedFile[];
};
export type ConversationRecord = ConversationSummary & { messages: TranscriptMessage[] };
export type ConversationPage = { conversations: ConversationSummary[]; next_cursor: string | null };
export type ExportFormat = "json" | "jsonl" | "csv" | "md";

// A file saved to your Owl Bot cloud storage (the Storage page).
export type StoredFile = { key: string; filename: string; folder: string; size: number; indexed: boolean };
export type WordDocumentOptions = PerCall & {
    title: string;
    // The content, in Markdown (headings, lists, tables, bold…).
    markdown: string;
    subtitle?: string;
    // Default: from the title. ".docx" is added.
    filename?: string;
    // Folder in your storage, e.g. "Owl Bot/Notes" (default "Owl Bot").
    folder?: string;
};

export class OwlError extends Error {
    constructor(message: string, public status: number, public code: string) {
        super(message);
        this.name = "OwlError";
    }
}

const env = (name: string): string | undefined => {
    const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
    return g.process?.env?.[name];
};

type Wire = { conversation_id: string; output_text: string; model: string; files: GeneratedFile[]; usage: Usage | null };
const toResult = (w: Wire): Result => ({ text: w.output_text, conversationId: w.conversation_id, model: w.model, files: w.files ?? [], usage: w.usage ?? null });
const inputOf = (o: { input?: Input }) => {
    if (o.input === undefined || o.input === null || (typeof o.input === "string" && !o.input.trim())) throw new OwlError("Pass `input`: the message to send.", 400, "bad_request");
    return o.input;
};

export class Owl {
    readonly agents: Agents;
    readonly models: Models;
    readonly files: Files;
    readonly conversations: Conversations;
    readonly documents: Documents;
    readonly storage: Storage;

    constructor(private options: ClientOptions = {}) {
        this.agents = new Agents(this);
        this.models = new Models(this);
        this.files = new Files(this);
        this.conversations = new Conversations(this);
        this.documents = new Documents(this);
        this.storage = new Storage(this);
    }

    // One message to a model; resolves with the whole reply.
    async call(o: CallOptions): Promise<Result> {
        if (o.tools && Object.keys(o.tools).length) return drain(this.stream(o));
        return toResult(await this.request<Wire>("POST", "/chat", o, chatBody(o)));
    }

    // The same, as events while the reply is written.
    stream(o: CallOptions): AsyncGenerator<StreamEvent, Result> {
        return this.events("/chat", o, { ...chatBody(o), stream: true }, o.tools);
    }

    // A conversation that remembers its id between messages.
    conversation(o: Omit<CallOptions, "input" | "conversationId"> & { conversationId?: string } = {}): Conversation {
        return new Conversation((input, id, x) => this.call({ ...o, ...x, input, conversationId: id }), (input, id, x) => this.stream({ ...o, ...x, input, conversationId: id }), o.conversationId);
    }

    // ── transport (used by the resource classes) ──

    /** @internal */
    async request<T>(method: string, path: string, o: PerCall = {}, body?: unknown): Promise<T> {
        const res = await this.send(method, path, o, body);
        if (!res.ok) throw await errorOf(res);
        return (res.status === 204 ? undefined : await res.json()) as T;
    }

    /** @internal */
    async raw(path: string, o: PerCall = {}): Promise<Response> {
        const res = await this.send("GET", path, o);
        if (!res.ok) throw await errorOf(res);
        return res;
    }

    /** @internal */
    async *events(path: string, o: PerCall, body: Record<string, unknown>, tools?: LocalTools): AsyncGenerator<StreamEvent, Result> {
        const local = tools && Object.keys(tools).length ? tools : null;
        const res = await this.send("POST", path, o, local ? { ...body, tools: toolSpecs(local) } : body, "text/event-stream");
        if (!res.ok) throw await errorOf(res);
        if (!res.body) throw new OwlError("The server sent no stream.", 502, "no_stream");
        // Tool calls run while the stream goes on (parallel ones overlap).
        const running = new Set<Promise<void>>();
        let failed: OwlError | null = null;
        for await (const { event, data } of sse(res.body)) {
            if (failed) throw failed;
            if (event === "tool_request" && local) {
                const call = { id: String(data.id), name: String(data.name), arguments: (data.arguments ?? {}) as Record<string, unknown> };
                yield { type: "tool_call", ...call };
                const job: Promise<void> = this.runLocal(local, call, o)
                    .catch((err) => { failed = err instanceof OwlError ? err : new OwlError(String(err?.message ?? err), 0, "tool_result_failed"); })
                    .finally(() => { running.delete(job); });
                running.add(job);
                continue;
            }
            if (event === "start") yield { type: "start", conversationId: data.conversation_id };
            else if (event === "text") yield { type: "text", delta: data.delta };
            else if (event === "tool") yield { type: "tool", id: data.id, name: data.name, status: data.status };
            else if (event === "file") yield { type: "file", file: data };
            else if (event === "error") throw new OwlError(data.message ?? "The run failed.", data.status ?? 502, data.code ?? "run_failed");
            else if (event === "done") {
                await Promise.all(running);
                const result = toResult(data);
                yield { type: "done", result };
                return result;
            }
        }
        throw new OwlError("The stream ended before the reply finished.", 502, "stream_ended");
    }

    // Runs one of the caller's tools and posts its result (or error) back.
    private async runLocal(tools: LocalTools, call: { id: string; name: string; arguments: Record<string, unknown> }, o: PerCall): Promise<void> {
        const tool = Object.prototype.hasOwnProperty.call(tools, call.name) ? tools[call.name] : undefined;
        let body: { output: unknown } | { error: string };
        try {
            if (!tool) throw new Error(`No tool called "${call.name}" here.`);
            const output = await tool.run(call.arguments, { callId: call.id, signal: o.signal });
            body = { output: output === undefined ? null : output };
        } catch (err) {
            body = { error: String((err as Error)?.message ?? err) || "The tool failed." };
        }
        const res = await this.send("POST", `/tool-results/${encodeURIComponent(call.id)}`, { ...o, timeout: 60_000 }, body);
        // 404: the call expired or the run stopped — nothing is waiting any more.
        if (!res.ok && res.status !== 404) throw await errorOf(res);
    }

    private async send(method: string, path: string, o: PerCall, body?: unknown, accept = "application/json"): Promise<Response> {
        const apiKey = o.apiKey ?? this.options.apiKey ?? env("OWLBOT_API_KEY");
        if (!apiKey) throw new OwlError("Pass apiKey (an sk-owl-… key from Owl Bot → Developer API), or set OWLBOT_API_KEY.", 401, "missing_api_key");
        const base = (o.baseUrl ?? this.options.baseUrl ?? env("OWLBOT_BASE_URL") ?? "http://localhost:3000").replace(/\/+$/, "");
        const timeout = o.timeout ?? this.options.timeout ?? 600_000;
        const signals = [AbortSignal.timeout(timeout), ...(o.signal ? [o.signal] : [])];
        const doFetch = this.options.fetch ?? fetch;
        try {
            return await doFetch(`${base}/api/sdk${path}`, {
                method,
                headers: { Authorization: `Bearer ${apiKey}`, Accept: accept, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: signals.length > 1 ? anySignal(signals) : signals[0],
            });
        } catch (err) {
            if ((err as Error)?.name === "TimeoutError") throw new OwlError(`No answer within ${Math.round(timeout / 1000)} s.`, 408, "timeout");
            if ((err as Error)?.name === "AbortError") throw new OwlError("The request was cancelled.", 499, "cancelled");
            throw new OwlError(`Couldn't reach Owl Bot at ${base}: ${(err as Error)?.message ?? err}`, 0, "network_error");
        }
    }
}

const limitsBody = (l?: Limits) => (l && (l.maxRounds !== undefined || l.maxMinutes !== undefined)
    ? { limits: { ...(l.maxRounds !== undefined ? { max_rounds: l.maxRounds } : {}), ...(l.maxMinutes !== undefined ? { max_minutes: l.maxMinutes } : {}) } }
    : {});

const toolSpecs = (tools: LocalTools) => Object.entries(tools).map(([name, t]) => ({
    name,
    description: t.description,
    parameters: t.parameters ?? { type: "object", properties: {}, required: [] },
    ...(t.parallel ? { parallel: true } : {}),
}));

// A stream's final result.
async function drain(events: AsyncGenerator<StreamEvent, Result>): Promise<Result> {
    for (;;) {
        const next = await events.next();
        if (next.done) return next.value;
    }
}

const chatBody = (o: CallOptions) => ({
    input: inputOf(o),
    ...(o.model ? { model: o.model } : {}),
    ...(o.provider ? { provider: o.provider } : {}),
    ...(o.instructions ? { instructions: o.instructions } : {}),
    ...(o.conversationId ? { conversation_id: o.conversationId } : {}),
    ...limitsBody(o.limits),
});

class Agents {
    constructor(private owl: Owl) {}

    async list(o: PerCall = {}): Promise<AgentInfo[]> {
        return (await this.owl.request<{ agents: AgentInfo[] }>("GET", "/agents", o)).agents;
    }

    // One message to an agent; resolves with its whole reply (and any files it made).
    async run(o: AgentRunOptions): Promise<Result> {
        if (o.tools && Object.keys(o.tools).length) return drain(this.stream(o));
        return toResult(await this.owl.request<Wire>("POST", agentPath(o.agent), o, agentBody(o)));
    }

    stream(o: AgentRunOptions): AsyncGenerator<StreamEvent, Result> {
        return this.owl.events(agentPath(o.agent), o, { ...agentBody(o), stream: true }, o.tools);
    }

    // A conversation with one agent that remembers its id between messages.
    conversation(o: Omit<AgentRunOptions, "input" | "conversationId"> & { conversationId?: string }): Conversation {
        return new Conversation((input, id, x) => this.run({ ...o, ...x, input, conversationId: id }), (input, id, x) => this.stream({ ...o, ...x, input, conversationId: id }), o.conversationId);
    }
}

const agentPath = (agent: string) => {
    if (!agent) throw new OwlError("Pass `agent`: the agent's id (see agents.list()).", 400, "bad_request");
    return `/agents/${encodeURIComponent(agent)}/run`;
};
const agentBody = (o: AgentRunOptions) => ({ input: inputOf(o), ...(o.conversationId ? { conversation_id: o.conversationId } : {}), ...limitsBody(o.limits) });

class Models {
    constructor(private owl: Owl) {}
    // The models you can use (App and your own keys) and your default.
    list(o: PerCall = {}): Promise<ModelList> {
        return this.owl.request<ModelList>("GET", "/models", o);
    }
}

class Files {
    constructor(private owl: Owl) {}
    // A file from a result's `files` (Word, Excel, or anything an agent saved).
    async download(id: string, o: PerCall = {}): Promise<{ filename: string; mime: string; data: Uint8Array }> {
        const res = await this.owl.raw(`/files/${encodeURIComponent(id)}`, o);
        const disposition = res.headers.get("content-disposition") ?? "";
        const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
        const filename = star ? decodeURIComponent(star) : /filename="([^"]+)"/i.exec(disposition)?.[1] ?? id;
        return { filename, mime: res.headers.get("content-type") ?? "application/octet-stream", data: new Uint8Array(await res.arrayBuffer()) };
    }
}

class Documents {
    constructor(private owl: Owl) {}
    // A Word document (in your document style) saved to your cloud storage and
    // indexed in your knowledge base. Download it with storage.download(key).
    createWord(o: WordDocumentOptions): Promise<StoredFile> {
        const { title, markdown, subtitle, filename, folder } = o;
        return this.owl.request<StoredFile>("POST", "/documents/word", o, { title, markdown, subtitle, filename, folder });
    }
}

class Storage {
    constructor(private owl: Owl) {}
    // A file of your cloud storage, by its key.
    async download(key: string, o: PerCall = {}): Promise<{ filename: string; data: Uint8Array }> {
        const res = await this.owl.raw(`/storage/file${query({ key })}`, o);
        const disposition = res.headers.get("content-disposition") ?? "";
        const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
        const filename = star ? decodeURIComponent(star) : /filename="([^"]+)"/i.exec(disposition)?.[1] ?? key.split("/").pop() ?? key;
        return { filename, data: new Uint8Array(await res.arrayBuffer()) };
    }
}

const query = (params: Record<string, string | number | boolean | Date | undefined | null>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === "") continue;
        q.set(k, v instanceof Date ? v.toISOString() : String(v));
    }
    const s = q.toString();
    return s ? `?${s}` : "";
};
const filterQuery = (f: HistoryFilter) => ({ agent: f.agent, api_key: f.keyId, since: f.since, until: f.until });

class Conversations {
    constructor(private owl: Owl) {}

    // A page of conversations, newest first. Pass next_cursor back for the next page.
    list(o: PerCall & HistoryFilter & { limit?: number; cursor?: string } = {}): Promise<ConversationPage> {
        return this.owl.request<ConversationPage>("GET", `/conversations${query({ ...filterQuery(o), limit: o.limit, cursor: o.cursor })}`, o);
    }

    // Every conversation, page after page:  for await (const c of owl.conversations.listAll()) …
    async *listAll(o: PerCall & HistoryFilter = {}): AsyncGenerator<ConversationSummary> {
        let cursor: string | undefined;
        do {
            const page = await this.list({ ...o, limit: 100, cursor });
            yield* page.conversations;
            cursor = page.next_cursor ?? undefined;
        } while (cursor);
    }

    // One conversation with its messages. tools: true adds each tool step.
    get(id: string, o: PerCall & { tools?: boolean } = {}): Promise<ConversationRecord> {
        return this.owl.request<ConversationRecord>("GET", `/conversations/${encodeURIComponent(id)}${query({ tools: o.tools })}`, o);
    }

    // Your history as a file's text: json, jsonl (one conversation a line), csv
    // (one message a row) or md. Pass `id` for one conversation (md or json).
    async export(o: PerCall & HistoryFilter & { format?: ExportFormat; id?: string; tools?: boolean } = {}): Promise<{ filename: string; mime: string; text: string }> {
        const format = o.format ?? (o.id ? "md" : "json");
        const path = o.id
            ? `/conversations/${encodeURIComponent(o.id)}/export${query({ format, tools: o.tools })}`
            : `/conversations/export${query({ ...filterQuery(o), format, tools: o.tools })}`;
        const res = await this.owl.raw(path, o);
        const filename = /filename="([^"]+)"/i.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? `owlbot-history.${format}`;
        return { filename, mime: res.headers.get("content-type") ?? "text/plain", text: await res.text() };
    }

    async delete(id: string, o: PerCall = {}): Promise<void> {
        await this.owl.request<void>("DELETE", `/conversations/${encodeURIComponent(id)}`, o);
    }
}

export class Conversation {
    constructor(
        private sendFn: (input: Input, id?: string, o?: PerCall) => Promise<Result>,
        private streamFn: (input: Input, id?: string, o?: PerCall) => AsyncGenerator<StreamEvent, Result>,
        public id?: string,
    ) {}

    // `o`: per-message options, e.g. { signal } to stop this answer.
    async send(input: Input, o?: PerCall): Promise<Result> {
        const r = await this.sendFn(input, this.id, o);
        this.id = r.conversationId;
        return r;
    }

    async *stream(input: Input, o?: PerCall): AsyncGenerator<StreamEvent, Result> {
        const events = this.streamFn(input, this.id, o);
        while (true) {
            const next = await events.next();
            if (next.done) return next.value;
            if (next.value.type === "start") this.id = next.value.conversationId;
            yield next.value;
        }
    }
}

// AbortSignal.any (Node 20.3+), with a fallback for older runtimes.
function anySignal(signals: AbortSignal[]): AbortSignal {
    const any = (AbortSignal as { any?: (s: AbortSignal[]) => AbortSignal }).any;
    if (any) return any.call(AbortSignal, signals);
    const c = new AbortController();
    for (const s of signals) {
        if (s.aborted) { c.abort(s.reason); break; }
        s.addEventListener("abort", () => c.abort(s.reason), { once: true });
    }
    return c.signal;
}

async function errorOf(res: Response): Promise<OwlError> {
    let message = `Owl Bot answered ${res.status}.`;
    let code = "http_error";
    try {
        const j = await res.json();
        message = j?.error?.message ?? j?.message ?? message;
        code = j?.error?.code ?? code;
    } catch { /* not JSON */ }
    return new OwlError(message, res.status, code);
}

// Server-sent events → { event, data } (data parsed as JSON).
async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: any }> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let event = "message";
    let data = "";
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, nl).replace(/\r$/, "");
                buffer = buffer.slice(nl + 1);
                if (line === "") {
                    if (data) {
                        let parsed: any = data;
                        try { parsed = JSON.parse(data); } catch { /* plain text */ }
                        yield { event, data: parsed };
                    }
                    event = "message";
                    data = "";
                } else if (line.startsWith("event:")) event = line.slice(6).trim();
                else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trimStart();
            }
        }
    } finally {
        reader.releaseLock();
    }
}

// Ready to use with apiKey (and baseUrl) per call, or OWLBOT_API_KEY / OWLBOT_BASE_URL.
const owl = new Owl();
export default owl;
export const call = (o: CallOptions) => owl.call(o);
export const stream = (o: CallOptions) => owl.stream(o);
export const agents = owl.agents;
export const models = owl.models;
export const files = owl.files;
export const conversations = owl.conversations;
export const documents = owl.documents;
export const storage = owl.storage;
