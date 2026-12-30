import express, { NextFunction, Request, Response, Router } from "express";
import { DocumentError } from "../core/documents/document_service";
import { CloudFileError } from "../core/documents/cloud_files";
import type { AgentRuntime } from "../core/runtime";
import type { ContentPart, LLMMessage } from "../types/llm_message";
import { chatRateLimit } from "../infra/rate_limit";
import type { ApiHistory } from "../service/api_history";
import { ClientToolBroker, ClientToolError, parseClientTools } from "../core/client_tools/client_tools";
import { CALLER_LIMIT_RANGES, type RunLimits } from "../llms/tool_loop_guard";
import { createApiHistoryRouter } from "./api_history_routes";

// /api/sdk — what the Gluon SDK (sdk/typescript) calls, with the same
// sk-gluon-… keys as the developer API. Everything runs as the key's owner,
// exactly like their chats in the app: their App / My key choice picks the
// model and pays for it, plan limits apply, and agents run as they do in chat.
//   GET  /api/sdk/models               the models the owner can use, and their default
//   POST /api/sdk/chat                 one message to a model (JSON or a stream)
//   GET  /api/sdk/agents               the owner's agents and provider agents
//   POST /api/sdk/agents/:id/run       one message to an agent (JSON or a stream)
//   GET  /api/sdk/files/:id            a file an agent made (Word, Excel, sandbox files)
//   /api/sdk/conversations             history: list, read, export, delete (api_history_routes)
//   POST /api/sdk/tool-results/:id     the result of a tool the caller runs itself (`tools`, streams only)
// A conversation is a chat session (source "api", kept out of the app's chat
// list); pass its conversation_id to continue it.

const MAX_TEXT = 100_000;
const MAX_IMAGES = 10;
const MAX_INSTRUCTIONS = 20_000;

type ProviderOption = { id: string; label: string; byok: boolean; defaultModel: string; models: { id: string }[] };

export type SdkDeps = {
    authenticate(token: string): Promise<{ id: string; user_id: string; disabled: boolean } | null>;
    // Records when the key was last used (shown on the Developer API page).
    touchKey?(id: string): Promise<void>;
    runtime: Pick<AgentRuntime, "prepare">;
    messages: { createSession(userId: string, source: "api", title?: string): Promise<{ id: string }> };
    models: { listFor(userId: string): Promise<{ providers: ProviderOption[]; defaultProvider: string | null }> };
    agents: { list(userId: string): Promise<{ id: string; name: string; icon: string; description: string; provider: string | null; model: string | null }[]> };
    nativeAgents?: { overview(userId: string): Promise<{ agents: { id: string; name: string; icon: string; description: string; provider: string; model: string; key_id?: string | null; active: boolean }[] }> };
    // Which agent a chat belongs to (null: not this user's chat).
    sessionLink(sessionId: string, userId: string): Promise<{ agent_id: string | null; native_agent_id: string | null } | null>;
    files?: { load(userId: string, id: string): Promise<{ filename: string; mime: string; buffer: Buffer }> };
    // Conversation history, and tagging new conversations with the key that started them.
    history?: ApiHistory;
    tagSession?(sessionId: string, keyId: string): Promise<void>;
    // Tools the caller runs on its own machine (gluon-code's files and commands).
    clientTools?: ClientToolBroker;
    // Word documents built with the user's document style (the Python service)…
    documents?: { buildWord(userId: string, args: unknown): Promise<{ buffer: Buffer; filename: string; mime: string }> };
    // …saved to their cloud storage (the Storage page) and read back.
    cloudFiles?: {
        save(userId: string, folder: unknown, file: { buffer: Buffer; filename: string; mime: string }): Promise<{ key: string; filename: string; folder: string; size: number; indexed: boolean }>;
        read(userId: string, key: unknown): Promise<{ buffer: Buffer; filename: string } | null>;
    };
};

const MAX_DOCUMENT_MARKDOWN = 400_000;

type Authed = Request & { ownerId?: string; keyId?: string };

export class SdkError extends Error {
    constructor(message: string, public status = 400, public code = "bad_request") {
        super(message);
    }
}

const send = (res: Response, err: unknown) => {
    const status = Number((err as any)?.status ?? (err as any)?.statusCode) || 500;
    if (status >= 500) console.error("[sdk] request failed:", err);
    // SdkErrors are written for the caller; other 5xx details stay in the log.
    const message = err instanceof SdkError || (status < 500 && err instanceof Error) ? (err as Error).message : "Something went wrong. Please try again.";
    const code = err instanceof SdkError ? err.code : status === 401 ? "invalid_api_key" : status === 403 ? "forbidden" : status === 404 ? "not_found" : status >= 500 ? "server_error" : "bad_request";
    if (!res.headersSent) res.status(status).json({ error: { message, code } });
};

const h = (fn: (req: Authed, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
    fn(req as Authed, res).catch((err) => send(res, err));
};

// The SDK's input → the user message the runtime expects. A string, or parts:
// { type: "text", text } | { type: "image", data, media_type } | { type: "image_url", url }.
export function toUserMessage(input: unknown): LLMMessage {
    const raw = typeof input === "string" ? (input.trim() ? [{ type: "text", text: input }] : null) : Array.isArray(input) ? input : null;
    if (!raw || !raw.length) throw new SdkError("Send \"input\": a message string, or a list of text and image parts.");
    const parts: ContentPart[] = [];
    let chars = 0;
    let images = 0;
    for (const p of raw as any[]) {
        if (p?.type === "text" && typeof p.text === "string") {
            chars += p.text.length;
            if (p.text.trim()) parts.push({ type: "text", text: p.text } as ContentPart);
        } else if (p?.type === "image" && typeof p.data === "string") {
            images++;
            const mediaType = String(p.media_type ?? "image/png");
            if (!/^image\/(png|jpeg|gif|webp)$/.test(mediaType)) throw new SdkError("Images must be PNG, JPEG, GIF or WebP.");
            parts.push({ type: "input_base64_image", source: { type: "base64", media_type: mediaType, data: p.data } } as unknown as ContentPart);
        } else if (p?.type === "image_url" && typeof p.url === "string" && /^https:\/\//i.test(p.url)) {
            images++;
            parts.push({ type: "input_url_image", image_url: { url: p.url } } as unknown as ContentPart);
        } else {
            throw new SdkError("Each input part must be { type: \"text\", text }, { type: \"image\", data, media_type } or { type: \"image_url\", url } (https).");
        }
    }
    if (chars > MAX_TEXT) throw new SdkError(`The message is too long (at most ${MAX_TEXT} characters).`);
    if (images > MAX_IMAGES) throw new SdkError(`Send at most ${MAX_IMAGES} images at a time.`);
    if (!parts.length) throw new SdkError("The message is empty.");
    return { type: "message", role: "user", content: parts };
}

// { max_rounds, max_minutes } → the answer's budget (undefined: the default).
export function parseLimits(raw: unknown): RunLimits | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "object" || Array.isArray(raw)) throw new SdkError("\"limits\" must be { max_rounds, max_minutes }.");
    const out: RunLimits = {};
    const field = (key: "max_rounds" | "max_minutes", name: "maxRounds" | "maxMinutes") => {
        const v = (raw as Record<string, unknown>)[key];
        if (v === undefined || v === null) return;
        const range = CALLER_LIMIT_RANGES[name];
        const n = Number(v);
        if (!Number.isInteger(n) || n < range.min || n > range.max) throw new SdkError(`limits.${key} must be a whole number from ${range.min} to ${range.max}.`);
        out[name] = n;
    };
    field("max_rounds", "maxRounds");
    field("max_minutes", "maxMinutes");
    return Object.keys(out).length ? out : undefined;
}

// "claude-opus-5-5" (and optionally a provider) → the provider that serves it
// for this user, preferring their default. No model: their default.
export function pickModel(providers: ProviderOption[], defaultProvider: string | null, model?: string, provider?: string): { provider?: string; model?: string } {
    if (!model && !provider) return {};
    if (provider) {
        const p = providers.find((x) => x.id === provider);
        if (!p) throw new SdkError(`Unknown provider "${provider}". GET /models lists the ones you can use.`, 404, "model_not_found");
        if (model && !p.models.some((m) => m.id === model)) throw new SdkError(`"${provider}" has no model "${model}".`, 404, "model_not_found");
        return { provider: p.id, model: model ?? p.defaultModel };
    }
    const ordered = [...providers].sort((a, b) => Number(b.id === defaultProvider) - Number(a.id === defaultProvider));
    const p = ordered.find((x) => x.models.some((m) => m.id === model));
    if (!p) throw new SdkError(`Model "${model}" isn't available to you. GET /models lists the ones you can use.`, 404, "model_not_found");
    return { provider: p.id, model };
}

type Out = { conversation_id: string; output_text: string; files: { id: string; filename: string; kind: string; size: number }[]; usage: unknown; model: string };

// A turn's provider chunks → the SDK's events: text, tool, file, usage, error.
async function* sdkEvents(stream: AsyncIterable<LLMMessage>, out: Out): AsyncGenerator<{ event: string; data: unknown }> {
    const toolNames = new Map<string, string>();
    for await (const chunk of stream) {
        const c = chunk as any;
        if (c.type === "message" && c.role === "assistant" && Array.isArray(c.content)) {
            for (const part of c.content) {
                if (part?.type === "text" && part.text) {
                    out.output_text += part.text;
                    yield { event: "text", data: { delta: part.text } };
                }
            }
        } else if (c.type === "function_call" && c.name) {
            if (out.output_text && !out.output_text.endsWith("\n")) out.output_text += "\n\n";
            const id = String(c.tool_call_id ?? c.call_id ?? c.id ?? "");
            toolNames.set(id, c.name);
            yield { event: "tool", data: { id, name: c.name, status: "started" } };
        } else if (c.type === "function_call_output") {
            const id = String(c.tool_call_id ?? c.call_id ?? "");
            let output = c.output;
            if (typeof output === "string") { try { output = JSON.parse(output); } catch { /* plain text */ } }
            const f = output?.generated_file;
            if (f && typeof f.id === "string") {
                const file = { id: f.id, filename: String(f.filename), kind: String(f.kind), size: Number(f.size) || 0 };
                out.files.push(file);
                yield { event: "file", data: file };
            }
            yield { event: "tool", data: { id, name: toolNames.get(id) ?? null, status: "done" } };
        } else if (c.type === "client_tool_request" && c.request) {
            // The caller runs this one and POSTs the result to /tool-results/:id.
            yield { event: "tool_request", data: c.request };
        } else if (c.type === "usage") {
            out.usage = c.usage ?? null;
            if (c.usage?.model) out.model = String(c.usage.model);
        } else if (c.type === "error") {
            // Out of credit or no plan: kept apart, so a client can point to Plan & credit.
            if (c.code === "quota_exceeded") throw new SdkError(String(c.message ?? "You're out of credit."), 402, "quota_exceeded");
            throw new SdkError(String(c.message ?? "Something went wrong."), 502, "run_failed");
        } else if (c.type === "cancelled") {
            throw new SdkError("The run was stopped.", 499, "cancelled");
        }
    }
}

async function authenticate(deps: SdkDeps, req: Authed): Promise<void> {
    const header = String(req.headers.authorization ?? "");
    const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    const key = token ? await deps.authenticate(token).catch(() => null) : null;
    if (!key) throw new SdkError("Invalid or missing API key. Create one under Developer API in Gluon and pass it as apiKey.", 401, "invalid_api_key");
    if (key.disabled) throw new SdkError("This API key is turned off.", 403, "key_disabled");
    req.ownerId = key.user_id;
    req.keyId = key.id;
    void deps.touchKey?.(key.id).catch(() => {});
    // The chat rate limit counts per account (req.user), like the app's.
    (req as any).user = { uid: key.user_id, sub: key.user_id };
}

export function createSdkRouter(deps: SdkDeps): Router {
    const r = Router();
    r.use(express.json({ limit: "20mb" }));

    // Every route: the API key → its owner.
    r.use((req: Request, res: Response, next: NextFunction) => {
        authenticate(deps, req as Authed).then(() => next(), (err) => send(res, err));
    });

    if (deps.history) r.use("/conversations", createApiHistoryRouter(deps.history));

    r.get("/models", h(async (req, res) => {
        const list = await deps.models.listFor(req.ownerId!);
        res.json({
            default: list.defaultProvider ? { provider: list.defaultProvider, model: list.providers.find((p) => p.id === list.defaultProvider)?.defaultModel ?? null } : null,
            problem: null,
            models: list.providers.flatMap((p) => p.models.map((m) => ({
                model: m.id, provider: p.id, provider_label: p.label, source: p.byok ? "own_key" : "app",
            }))),
        });
    }));

    r.get("/agents", h(async (req, res) => {
        const [agents, native] = await Promise.all([deps.agents.list(req.ownerId!), deps.nativeAgents?.overview(req.ownerId!) ?? null]);
        res.json({
            agents: [
                ...agents.map((a) => ({ id: a.id, type: "agent", name: a.name, icon: a.icon, description: a.description, model: a.model, provider: a.provider, available: true })),
                ...(native?.agents ?? []).map((a) => ({ id: a.id, type: "provider_agent", name: a.name, icon: a.icon, description: a.description, model: a.model, provider: a.provider, available: a.active })),
            ],
        });
    }));

    // The caller's own tools (checked before anything is created).
    const clientTools = (req: Authed, providerAgent: boolean) => {
        let specs;
        try { specs = parseClientTools(req.body?.tools); } catch (err) { throw new SdkError((err as Error).message, 400, "invalid_tools"); }
        if (!specs.length) return [];
        if (!deps.clientTools) throw new SdkError("This server doesn't run caller tools.", 400, "invalid_tools");
        if (req.body?.stream !== true) throw new SdkError("Tools need a stream (stream: true): their calls arrive as tool_request events.", 400, "invalid_tools");
        if (providerAgent) throw new SdkError("Provider agents can't use your own tools yet: their tools run at the provider. Use one of your Gluon agents or a model.", 400, "invalid_tools");
        return deps.clientTools.toolsFor(req.ownerId!, specs);
    };

    // One turn in a conversation (new or continued), answered as JSON or a stream.
    const runTurn = async (req: Authed, res: Response, target: { agentId?: string; nativeAgentId?: string; provider?: string; model?: string; instructions?: string }) => {
        const userId = req.ownerId!;
        const input = toUserMessage(req.body?.input ?? req.body?.message);
        const tools = clientTools(req, Boolean(target.nativeAgentId));
        const limits = parseLimits(req.body?.limits);
        let conversationId = typeof req.body?.conversation_id === "string" ? req.body.conversation_id : "";
        if (conversationId) {
            const link = await deps.sessionLink(conversationId, userId);
            if (!link) throw new SdkError("Conversation not found.", 404, "conversation_not_found");
            const belongsTo = link.native_agent_id ?? link.agent_id ?? null;
            if (belongsTo !== (target.nativeAgentId ?? target.agentId ?? null)) {
                throw new SdkError(belongsTo ? "That conversation belongs to another agent." : "That conversation isn't an agent's — continue it with gluon.call.", 400, "conversation_mismatch");
            }
        } else {
            const first = (input.content as any[]).find((p) => p?.type === "text")?.text ?? "API chat";
            conversationId = (await deps.messages.createSession(userId, "api", String(first).slice(0, 60))).id;
            if (req.keyId) await deps.tagSession?.(conversationId, req.keyId).catch((err) => console.warn("[sdk] couldn't tag conversation:", err));
        }

        const prepared = await deps.runtime.prepare({
            channel: "api",
            userId,
            sessionId: conversationId,
            input,
            provider: target.provider ?? null,
            model: target.model ?? null,
            strictModel: true,
            ...(target.agentId ? { agentId: target.agentId } : {}),
            ...(target.nativeAgentId ? { nativeAgentId: target.nativeAgentId } : {}),
            ...(target.instructions ? { instructions: target.instructions } : {}),
            ...(tools.length ? { extraTools: tools } : {}),
            ...(limits ? { limits } : {}),
        });
        if ("blocked" in prepared) throw new SdkError(prepared.blocked, 409, "agent_unavailable");

        const controller = new AbortController();
        res.on("close", () => { if (!res.writableEnded) controller.abort(); });
        const out: Out = { conversation_id: conversationId, output_text: "", files: [], usage: null, model: prepared.target.model };
        const events = sdkEvents(prepared.stream(controller.signal), out);

        if (req.body?.stream !== true) {
            for await (const _ of events) { /* collected into `out` */ }
            return res.json(out);
        }
        res.status(200);
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();
        const write = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        write("start", { conversation_id: conversationId });
        try {
            for await (const e of events) write(e.event, e.data);
            write("done", out);
        } catch (err) {
            const status = Number((err as any)?.status) || 500;
            if (status >= 500 && !(err instanceof SdkError)) console.error("[sdk] stream failed:", err);
            write("error", { message: err instanceof SdkError || status < 500 ? (err as Error).message : "Something went wrong. Please try again.", code: err instanceof SdkError ? err.code : "server_error", status });
        }
        res.end();
    };

    r.post("/chat", chatRateLimit(), h(async (req, res) => {
        const list = await deps.models.listFor(req.ownerId!);
        const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
        const choice = pickModel(list.providers, list.defaultProvider, str(req.body?.model), str(req.body?.provider));
        const instructions = str(req.body?.instructions);
        if (instructions && instructions.length > MAX_INSTRUCTIONS) throw new SdkError(`"instructions" is too long (at most ${MAX_INSTRUCTIONS} characters).`);
        await runTurn(req, res, { ...choice, instructions });
    }));

    r.post("/agents/:id/run", chatRateLimit(), h(async (req, res) => {
        const id = String(req.params.id);
        const [agents, native] = await Promise.all([deps.agents.list(req.ownerId!), deps.nativeAgents?.overview(req.ownerId!) ?? null]);
        if (agents.some((a) => a.id === id)) return runTurn(req, res, { agentId: id });
        const providerAgent = native?.agents.find((a) => a.id === id);
        if (!providerAgent) throw new SdkError("Agent not found. GET /agents lists yours.", 404, "agent_not_found");
        if (!providerAgent.active) throw new SdkError(`"${providerAgent.name}" is turned off: switch to its provider on the Provider agents page.`, 409, "agent_unavailable");
        return runTurn(req, res, { nativeAgentId: id });
    }));

    r.post("/tool-results/:id", h(async (req, res) => {
        if (!deps.clientTools) throw new SdkError("This server doesn't run caller tools.", 404, "not_found");
        try {
            await deps.clientTools.answer(req.ownerId!, String(req.params.id), req.body);
        } catch (err) {
            if (err instanceof ClientToolError) throw new SdkError(err.message, err.status, err.status === 404 ? "tool_call_not_found" : "bad_request");
            throw err;
        }
        res.status(204).send();
    }));

    r.get("/files/:id", h(async (req, res) => {
        if (!deps.files) throw new SdkError("Files aren't available on this server.", 404, "not_found");
        const f = await deps.files.load(req.ownerId!, String(req.params.id));
        res.setHeader("Content-Type", f.mime);
        res.setHeader("Content-Disposition", `attachment; filename="${f.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'")}"; filename*=UTF-8''${encodeURIComponent(f.filename)}`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.send(f.buffer);
    }));

    // A Word document from Markdown, saved to the user's cloud storage
    // (Storage page, folder "Gluon" by default) and indexed for search.
    r.post("/documents/word", h(async (req, res) => {
        if (!deps.documents || !deps.cloudFiles) throw new SdkError("Documents aren't available on this server.", 404, "not_found");
        const b = req.body ?? {};
        const title = typeof b.title === "string" ? b.title.trim() : "";
        const markdown = typeof b.markdown === "string" ? b.markdown : "";
        if (!title) throw new SdkError("title is required.");
        if (!markdown.trim()) throw new SdkError("markdown is required: the document's content.");
        if (markdown.length > MAX_DOCUMENT_MARKDOWN) throw new SdkError(`markdown is too long (max ${MAX_DOCUMENT_MARKDOWN.toLocaleString()} characters).`);
        const file = await deps.documents.buildWord(req.ownerId!, {
            title, markdown,
            subtitle: typeof b.subtitle === "string" ? b.subtitle : undefined,
            filename: typeof b.filename === "string" ? b.filename : undefined,
        }).catch((err) => { throw err instanceof DocumentError ? new SdkError(err.message, err.status) : err; });
        const saved = await deps.cloudFiles.save(req.ownerId!, b.folder, file).catch((err) => {
            throw err instanceof CloudFileError ? new SdkError(err.message, err.status) : err;
        });
        res.status(201).json(saved);
    }));

    // A file from the user's cloud storage, by its key (from /documents/word).
    r.get("/storage/file", h(async (req, res) => {
        if (!deps.cloudFiles) throw new SdkError("Storage isn't available on this server.", 404, "not_found");
        const f = await deps.cloudFiles.read(req.ownerId!, req.query.key).catch((err) => {
            throw err instanceof CloudFileError ? new SdkError(err.message, err.status, "forbidden") : err;
        });
        if (!f) throw new SdkError("No such file in your storage.", 404, "not_found");
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Disposition", `attachment; filename="${f.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'")}"; filename*=UTF-8''${encodeURIComponent(f.filename)}`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.send(f.buffer);
    }));

    return r;
}
