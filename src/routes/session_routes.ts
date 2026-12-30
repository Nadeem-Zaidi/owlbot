import "dotenv/config";  
import type express from "express";
import { kbScope } from "../core/workspaces/workspace_context";
import dotenv from "dotenv";
import { InvalidSession, SessionValidationError, ValidationError } from "../error_handling/app_error";
import { BaseRouter } from "./base_router";
import { MessageService } from "../service/message_service";
import { ILLM } from "../interfaces/illm";
import { LLMMessage } from "../types/llm_message";
import { LLMProvider, PROVIDER_LABELS } from "../llms/llm_factory";
import { modelLabel } from "../service/model_registry";
import { AgentService } from "../service/agents/agent_service";
import { NativeAgentService } from "../service/native_agents/native_agent_service";
import { KnowledgeBase } from "../service/knowledge_base";
import { BillingService } from "../service/billing/billing_service";
import { ModelRegistry } from "../service/model_registry";
import { AgentRuntime } from "../core/runtime";
import { DOCUMENTS_PACK } from "../core/documents/document_tools";
import { IMAGES_PACK } from "../core/images/image_tools";
import { createContainerFileHandler } from "../core/code_interpreter/container_files";
import { ChatCompactor, CompactError } from "../core/context/compactor";
dotenv.config();
const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? "";
const MAX_PINNED = 50;
const SESSIONS_PAGE_DEFAULT = 30;
const SESSIONS_PAGE_MAX = 100;

// Opaque page cursor for GET /sessions: base64url of [updated_at text, id].
const encodeCursor = (c: { ts: string; id: string }) => Buffer.from(JSON.stringify([c.ts, c.id])).toString("base64url");
function decodeCursor(raw: string): { ts: string; id: string } | null {
    try {
        const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
        if (Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && typeof v[1] === "string"
            && v[1].length <= 200 && !Number.isNaN(Date.parse(v[0]))) {
            return { ts: v[0], id: v[1] };
        }
    } catch { /* fall through */ }
    return null;
}


export class ChatMessages extends BaseRouter<MessageService> {
    providers: Map<LLMProvider, ILLM>;
    defaultProvider: LLMProvider;

    agents?: AgentService;
    nativeAgents?: NativeAgentService;
    kb?: KnowledgeBase;
    billing?: BillingService;
    // Server providers + the user's own keys (BYOK). Set from main.ts.
    registry?: ModelRegistry;
    // Runs every chat turn (shared with WhatsApp and schedules). Set from
    // main.ts; built from the fields above when not set (tests).
    runtime?: AgentRuntime;
    // Chat compaction: "Compact now" and whether a chat is summarized. Set from main.ts.
    compactor?: ChatCompactor;
    // Puts back the values the privacy router masked in stored messages.
    privacy?: { reveal<T>(sessionId: string, userId: string, value: T): Promise<T> };

    private getRuntime(): AgentRuntime {
        return this.runtime ??= new AgentRuntime({
            messageService: this.service,
            providers: this.providers,
            defaultProvider: this.defaultProvider,
            registry: this.registry,
            agents: this.agents,
            nativeAgents: this.nativeAgents,
            kb: this.kb,
            apiKey: OPENAI_API_KEY,
        });
    }

    constructor(messsageService: MessageService, providers: Map<LLMProvider, ILLM>, defaultProvider: LLMProvider, agents?: AgentService, nativeAgents?: NativeAgentService, kb?: KnowledgeBase) {
        super("/session", messsageService)
        this.providers = providers
        this.defaultProvider = defaultProvider
        this.agents = agents
        this.nativeAgents = nativeAgents
        this.kb = kb
    }
    registerRouter() {
        this.router.get("/messages", this.asyncHandler(async (req, res) => {
            res.send({ message: "working" });


        }));

        // Lists the providers that have an API key configured, so the UI's
        // model picker only offers ones that will actually work.
        this.router.get("/providers", this.asyncHandler(async (req, res) => {
            if (this.registry) return res.status(200).json(await this.registry.listFor(req.user!.sub));
            const providers = [...this.providers.entries()].map(([id, llm]) => ({
                id,
                label: PROVIDER_LABELS[id] ?? id,
                defaultModel: llm.getModel(),
                models: (llm.getModels?.() ?? [llm.getModel()]).map((m) => ({ id: m, label: modelLabel(m) })),
            }));
            return res.status(200).json({ providers, defaultProvider: this.defaultProvider });
        }));

        this.router.get("/get_session/:sessionId", this.asyncHandler(async (req, res) => {
            const { sessionId } = req.params; 
            try {
                if (!sessionId) throw new InvalidSession();
                const id = await this.service.getSession(sessionId as string, req.user!.sub);
                return res.status(200).json(id);
            } catch (err) {
                throw err;
            }
        }));

        this.router.get("/load_messages/:sessionId", this.asyncHandler(async (req, res) => {
            const { sessionId } = req.params; // was req.query.sessionId



            if (!sessionId) throw new InvalidSession();

            const isSessionValid: boolean = await this.service.isSessionValid(sessionId as string, req.user!.sub);
            if (!isSessionValid) throw new SessionValidationError();

            const stored = await this.service.loadMessages(sessionId as string, req.user!.sub);
            const sessions = this.privacy ? await this.privacy.reveal(String(sessionId), req.user!.sub, stored) : stored;
            return res.status(200).json(sessions);
        }));
        this.router.post("/new_session", this.asyncHandler(async (req, res) => {
            const userId = req.user!.sub;
            if (!userId) throw new ValidationError("user Id missing")
            const createdSessionId = await this.service.createSession(userId);
            return res.status(200).json(createdSessionId);

        }));

        this.router.get("/load_sessions", this.asyncHandler(async (req, res) => {
            const sessions = await this.service.getUserSessions(req.user!.sub);
            return res.status(200).json(sessions);
        }));

        // Paged chat list (Search page → "All chats", infinite scroll).
        // ?limit=30&cursor=<nextCursor from the previous page>
        this.router.get("/sessions", this.asyncHandler(async (req, res) => {
            const limit = Math.min(SESSIONS_PAGE_MAX, Math.max(1, Number(req.query.limit) || SESSIONS_PAGE_DEFAULT));
            let after: { ts: string; id: string } | undefined;
            if (typeof req.query.cursor === "string" && req.query.cursor) {
                const decoded = decodeCursor(req.query.cursor);
                if (!decoded) return res.status(400).json({ message: "Invalid page cursor" });
                after = decoded;
            }
            const page = await this.service.getUserSessionsPage(req.user!.sub, limit, after);
            return res.status(200).json({ sessions: page.sessions, nextCursor: page.next ? encodeCursor(page.next) : null });
        }));



        // Pin (favourite) or unpin a chat: { pinned: true | false }.
        this.router.put("/sessions/:sessionId/pin", this.asyncHandler(async (req, res) => {
            const sessionId = String(req.params.sessionId ?? "");
            if (typeof req.body?.pinned !== "boolean") return res.status(400).json({ message: "pinned must be true or false" });
            if (req.body.pinned && (await this.service.countPinned(req.user!.sub)) >= MAX_PINNED) {
                return res.status(400).json({ message: `You can pin up to ${MAX_PINNED} chats — unpin one first.` });
            }
            const result = await this.service.setPinned(sessionId, req.user!.sub, req.body.pinned).catch(() => null);
            if (!result) return res.status(404).json({ message: "Chat not found" });
            return res.status(200).json(result);
        }));

        this.router.delete("/delete/:sessionId", this.asyncHandler(async (req, res) => {
            const { sessionId } = req.params;

            if (typeof sessionId !== "string") {
                throw new InvalidSession();

            }
            if (!sessionId) {
                throw new InvalidSession();
            }

            const isSessionValid: boolean = await this.service.isSessionValid(sessionId as string, req.user!.sub);
            if (!isSessionValid) {
                throw new SessionValidationError();
            }

            await this.service.deleteSession(sessionId as string, req.user!.sub);
            return res.status(204).send(sessionId);
        }));





        // Whether older messages of this chat are summarized for the model, and
        // up to which stored message (the chat shows a divider there).
        this.router.get("/context/:sessionId", this.asyncHandler(async (req, res) => {
            const sessionId = String(req.params.sessionId ?? "");
            if (!sessionId) throw new InvalidSession();
            if (!(await this.service.isSessionValid(sessionId, req.user!.sub))) throw new SessionValidationError();
            const state = this.compactor ? await this.compactor.state(sessionId) : { summarized: false, uptoIndex: 0 };
            return res.json({ enabled: !!this.compactor, ...state });
        }));

        // "Compact now": summarize everything but the latest turn, with the
        // chat's model (or the one picked in the composer), optionally focused.
        this.router.post("/compact/:sessionId", this.asyncHandler(async (req, res) => {
            const sessionId = String(req.params.sessionId ?? "");
            const userId = req.user!.sub;
            if (!sessionId) throw new InvalidSession();
            if (!(await this.service.isSessionValid(sessionId, userId))) throw new SessionValidationError();
            if (!this.compactor) return res.status(409).json({ message: "Chat summaries aren't available on this server." });
            const body = req.body ?? {};
            const focus = typeof body.focus === "string" ? body.focus.slice(0, 500) : undefined;
            const target = await this.getRuntime().targetFor({
                userId, sessionId,
                provider: typeof body.provider === "string" ? body.provider : undefined,
                model: typeof body.model === "string" ? body.model : undefined,
                agentId: typeof body.agentId === "string" ? body.agentId : undefined,
            });
            if ("blocked" in target) return res.status(409).json({ message: target.blocked });
            if (target.kind === "native") return res.status(409).json({ message: "Provider agents keep their own context at the provider, so there's nothing to compact here." });
            try {
                const out = await this.compactor.compactNow(userId, sessionId, target.llm, target.model, focus);
                const state = await this.compactor.state(sessionId);
                return res.json({ compacted: out.compacted, summarizedMessages: out.summarizedMessages, ...state,
                    ...(out.compacted ? {} : { message: "There's nothing older to summarize yet." }) });
            } catch (err) {
                if (err instanceof CompactError) return res.status(err.status).json({ message: err.message });
                throw err;
            }
        }));

        this.router.post("/chat_stream", this.asyncHandler(async (req, res) => {
            const { llmMessage, currentSessionId, provider, model, agentId, nativeAgentId, toolPacks }: { llmMessage: LLMMessage, currentSessionId: any, provider?: string, model?: string, agentId?: string, nativeAgentId?: string, toolPacks?: unknown } = req.body;
            // Session check, attachments, agent and model choice all happen in
            // the runtime; a bad request is rejected here (400/404) before any
            // streaming starts.
            const prepared = await this.getRuntime().prepare({
                channel: "web",
                userId: req.user!.sub,
                sessionId: currentSessionId ? String(currentSessionId) : "",
                input: llmMessage,
                provider,
                model,
                strictModel: true,
                agentId: typeof agentId === "string" ? agentId : undefined,
                nativeAgentId: typeof nativeAgentId === "string" ? nativeAgentId : undefined,
                // Only packs this server knows ("documents" = Word & Excel).
                toolPacks: Array.isArray(toolPacks) ? [DOCUMENTS_PACK, IMAGES_PACK].filter((p) => toolPacks.includes(p)) : [],
                ...(req.workspace ? { kbScope: kbScope(req) } : {}),
                ...desktopAccess(req),
            });
            void this.billing?.rememberUser(req.user!.sub, req.user!.email);

            res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
            res.setHeader("Cache-Control", "no-cache, no-transform");
            res.setHeader("X-Accel-Buffering", "no"); // don't let a proxy buffer the stream
            if ("blocked" in prepared) {
                res.write(`event: error\ndata: ${JSON.stringify({ type: "error", message: prepared.blocked })}\n\n`);
                return res.end();
            }

            const abortController = new AbortController();
            // res "close" fires when the connection really closes (the user
            // pressed Stop or left). req "close" fires as soon as the request
            // body is read, which would abort every turn instantly.
            // writableEnded guards against a false abort after a normal finish.
            res.on("close", () => {
                if (!res.writableEnded) {
                    abortController.abort();
                }
            });

            const KNOWN_EVENTS = new Set([
                "message",
                "function_call",
                "function_call_arguments",
                "function_call_output",
                "session_title",
                "error",
                "mcp_call",
                "mcp_call_arguments",
                "mcp_call_output",
                "mcp_list_tools",
                "mcp_approval_request",
                "sources",
                "cancelled",
                "code_interpreter_call",
                "code_interpreter_call_code_delta",
                "code_interpreter_call_code_done",
                "code_interpreter_call_status",
                "code_interpreter_file",
                "usage",
                "approval_request",
                "approval_resolved",
                "browser_screenshot",
                // Local commands (desktop app) and keep-alives while a tool runs long.
                "local_command_request",
                "heartbeat",
                // Privacy router: what was masked, or that a local model answered.
                "privacy",
                // Older messages were summarized for this turn.
                "context_compacted",
                // Auto mode: which model answers, and why.
                "auto_route",
            ]);

            for await (const chunk of prepared.stream(abortController.signal)) {
                // NEW — this used to be a switch with one hardcoded case per
                // event type. Every type the provider yields that wasn't
                // listed there (mcp_*, sources, cancelled, and now the new
                // code_interpreter_* events) was silently dropped here and
                // never reached the browser — the client would see the
                // stream just end with no content and no error. Forwarding
                // by chunk.type directly means a future event type the
                // provider adds gets to the client automatically instead of
                // needing a matching case added here too.
                if (chunk.type && KNOWN_EVENTS.has(chunk.type)) {
                    res.write(
                        `event: ${chunk.type}\n` +
                        `data: ${JSON.stringify(chunk)}\n\n`
                    );
                }
            }
            res.end();
        }));

        // Proxies a file the code interpreter wrote inside its container (the
        // OpenAI key must never reach the browser). Ids are validated and the
        // container must be in one of this user's chats: see container_files.ts.
        this.router.get("/code_interpreter/files/:containerId/:fileId", this.asyncHandler(createContainerFileHandler({
            apiKey: OPENAI_API_KEY,
            ownsContainer: (userId, containerId) => this.service.ownsContainer(userId, containerId),
        })));

    }

}

// "X-Gluon-Desktop: shell; platform=win32" — sent by the Gluon desktop app
// when the user has allowed local commands. Faking it in a browser only
// makes the tool appear; nothing runs without the app's approval dialog.
function desktopAccess(req: express.Request): { localCommands?: { email: string | null; platform: string } } {
    const raw = String(req.headers["x-gluon-desktop"] ?? "");
    if (!/(^|;)\s*shell\s*(;|$)/i.test(raw)) return {};
    const platform = /platform=(win32|darwin|linux)/i.exec(raw)?.[1]?.toLowerCase() ?? "unknown";
    return { localCommands: { email: req.user?.email ?? null, platform } };
}
