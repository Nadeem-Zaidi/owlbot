import { IVectorDb } from "../../interfaces/vectordb/ivector";
import { ChatRunOptions, ILLM } from "../../interfaces/illm";
import { NativeAgentInput, NativeAgentRepository, NativeAgentRow, NativeMcpServer, NativeProvider } from "../../repository/native_agent_repository";
import { UsageRepository } from "../../repository/usage_repository";
import { EmbeddingProvider, createVectorSearchTool } from "../../tools/vector_tool";
import { LLMMessage } from "../../types/llm_message";
import { UsageTrackingLLM, usageIncrement } from "../../llms/usage_tracking";
import { collectReply } from "../../core/runtime/collect";
import { MessageService } from "../message_service";
import { AgentError, AgentService, codeFunctionDto, functionDto } from "../agents/agent_service";
import { assertPublicUrl, publicFetch } from "../agents/url_guard";
import { MAX_TOOL_OUTPUT_CHARS, callHttpFunction, codeFunctionTool, decryptCodeSecrets, httpFunctionTool } from "../agents/agent_tools";
import { codeFunctionsEnabled, isOwner } from "../agents/owner";
import { runPython } from "../../protos/client";
import { AgentCodeFunctionRow, AgentFunctionRow } from "../../repository/agent_repository";
import { ToolDefinition } from "../../types/type";
import { ModelPreference, isOnlyOwn } from "../../repository/model_preference_repository";
import { ATTACHMENT_LIMITS, ApprovalAnswer, ApprovalRequest, NativeAgentSpec, NativeAttachment, NativeBackend, NativeKeySource, NativeTool, OwnKeyRef, cancelAnswer, keyProvider, safeName } from "./native_types";
import type { GeneratedFileDto } from "../../core/documents/document_service";
import { redis, redisSubscriber } from "../../infra/redis";

// With several processes/servers, the answer may arrive at a different one
// than the process streaming the chat: pending approvals are kept in Redis and
// answers are relayed over this channel.
const APPROVAL_CHANNEL = "owlbot:approval-answers";
const approvalKey = (id: string) => `owlbot:approval:${id}`;

type Deps = {
    repo: NativeAgentRepository;
    backends: Map<NativeProvider, NativeBackend>;
    messageService: MessageService;
    usage: UsageRepository;
    vectorDb: IVectorDb;
    embed: EmbeddingProvider;
    // Regular agents' service: provider agents reuse its function validation.
    agents: AgentService;
    // Users' own API keys and model-source preference. With both of these,
    // a provider agent can run on the user's own key instead of the server's
    // provider account.
    keys?: NativeKeySource;
    ownBackend?: (provider: NativeProvider, key: OwnKeyRef) => NativeBackend;
    // Where files an agent makes in its sandbox are kept for the user.
    files?: { saveFile(userId: string, sessionId: string | null, filename: string, mime: string, data: Buffer): Promise<GeneratedFileDto> };
};

// A request's key_id → the account: null = the server's ("app"), else a key id.
const accountId = (raw: unknown): string | null => (raw === null || raw === "app" || raw === "" ? null : String(raw));

// The chat's name for a file an agent handed back (the UI shows it as a download card).
export const AGENT_FILE_TOOL = "agent_file";

// Which account an agent runs on, for the UI.
// `models` on a key: its own list (DeepSeek keys); null = the provider's list.
type ProviderAccounts = { app: boolean; keys: { id: string; label: string; models: string[] | null }[] };
const OWN_KEY_CACHE_MAX = 200;

const KB_TOOL = "search_knowledge_base";
// How long the hosted browser waits for the user to allow a site / sign in.
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

type PendingApproval = { userId: string; request: ApprovalRequest; resolve: (a: ApprovalAnswer) => void };

const MCP_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const PROVIDERS: NativeProvider[] = ["anthropic", "openai", "deepseek"];
const isProvider = (v: unknown): v is NativeProvider => PROVIDERS.includes(v as NativeProvider);
// Provider agent ids: "agent_…" (Claude), "agt_…"/"agent_…" (OpenAI), and similar.
const REMOTE_ID_RE = /^[A-Za-z0-9_-]{3,128}$/;
// How each provider is named to users, and the server's .env key for it.
const PROVIDER_INFO: Record<NativeProvider, { label: string; envKey: string }> = {
    anthropic: { label: "Claude", envKey: "ANTHROPIC_API_KEY" },
    openai: { label: "ChatGPT", envKey: "OPENAI_API_KEY" },
    deepseek: { label: "DeepSeek", envKey: "DEEPSEEK_API_KEY" },
};
const label = (p: string) => PROVIDER_INFO[p as NativeProvider]?.label ?? p;
const MAX_MCP_SERVERS = 10;

const str = (v: unknown, max: number, field: string, required = false): string => {
    const s = typeof v === "string" ? v.trim() : "";
    if (required && !s) throw new AgentError(`${field} is required`);
    if (s.length > max) throw new AgentError(`${field} must be at most ${max} characters`);
    return s;
};

// Agents that live in the provider's own agent platform (Claude Managed
// Agents / OpenAI Agents API). Separate from the regular agents, which run
// in this server's own loop. Only the provider the user has switched on is
// usable; the other provider's agents are kept but disabled.
export class NativeAgentService {
    // Browser approvals waiting for the user (one per open request).
    private approvals = new Map<string, PendingApproval>();
    private subscribed = false;
    // Backends on users' own keys, rebuilt when the key changes.
    private ownBackends = new Map<string, { stamp: number; backend: NativeBackend }>();

    constructor(private deps: Deps) {}

    // Answers relayed from other processes for approvals open in this one.
    private ensureSubscribed() {
        const sub = redisSubscriber();
        if (!sub || this.subscribed) return;
        this.subscribed = true;
        void sub.subscribe(APPROVAL_CHANNEL).catch((e) => console.error("[native-agents] subscribe failed:", e?.message));
        sub.on("message", (channel, raw) => {
            if (channel !== APPROVAL_CHANNEL) return;
            try {
                const { requestId, answer } = JSON.parse(raw) as { requestId: string; answer: ApprovalAnswer };
                this.approvals.get(requestId)?.resolve(answer);
            } catch { /* ignore malformed */ }
        });
    }

    // Waits for the user's answer; cancels on timeout or when the chat stops.
    waitForApproval(userId: string, request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer> {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (a: ApprovalAnswer) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal.removeEventListener("abort", onAbort);
                this.approvals.delete(request.requestId);
                void redis()?.del(approvalKey(request.requestId)).catch(() => {});
                resolve(a);
            };
            const onAbort = () => finish(cancelAnswer(request));
            const timer = setTimeout(() => finish(cancelAnswer(request)), APPROVAL_TIMEOUT_MS);
            if (signal.aborted) return finish(cancelAnswer(request));
            signal.addEventListener("abort", onAbort, { once: true });
            this.approvals.set(request.requestId, { userId, request, resolve: finish });
            const r = redis();
            if (r) {
                this.ensureSubscribed();
                void r.set(approvalKey(request.requestId), JSON.stringify({ userId, request }), "PX", APPROVAL_TIMEOUT_MS)
                    .catch((e) => console.error("[native-agents] couldn't store approval:", e?.message));
            }
        });
    }

    // The user's answer from the chat. Sign-in values go straight to OpenAI;
    // they are never stored or logged here.
    async answerApproval(userId: string, requestId: string, body: any): Promise<{ ok: true }> {
        let pending: { userId: string; request: ApprovalRequest; resolve: (a: ApprovalAnswer) => void } | undefined = this.approvals.get(requestId);
        const r = redis();
        if (!pending && r) {
            // Open in another process: validate here, relay the answer there.
            const stored = await r.get(approvalKey(requestId)).catch(() => null);
            if (stored) {
                const { userId: owner, request } = JSON.parse(stored) as { userId: string; request: ApprovalRequest };
                pending = { userId: owner, request, resolve: (answer) => { void r.publish(APPROVAL_CHANNEL, JSON.stringify({ requestId, answer })); } };
            }
        }
        if (!pending || pending.userId !== userId) throw new AgentError("This request has expired or was already answered", 404);
        const req = pending.request;
        if (req.kind === "origin") {
            const decision = body?.decision;
            if (decision !== "approve" && decision !== "deny" && decision !== "cancel") throw new AgentError("Choose allow or deny");
            pending.resolve({ kind: "origin", decision });
            return { ok: true };
        }
        if (body?.cancel === true) {
            pending.resolve({ kind: "signin", action: "cancel" });
            return { ok: true };
        }
        const known = new Map(req.fields.map((f) => [f.id, f]));
        const raw: any[] = Array.isArray(body?.fields) ? body.fields : [];
        if (raw.length > 6) throw new AgentError("Too many fields");
        const fields = raw.map((f) => {
            const id = String(f?.field_id ?? "");
            if (!known.has(id)) throw new AgentError("Unknown field");
            const value = typeof f?.value === "string" ? f.value : "";
            if (value.length > 4000) throw new AgentError("Value is too long");
            return { field_id: id, value };
        });
        let selected: string | null = null;
        if (req.options.length) {
            selected = typeof body?.selected_option === "string" ? body.selected_option : "";
            const option = req.options.find((o) => o.id === selected);
            if (!option) throw new AgentError("Choose a sign-in method");
            const allowed = new Set(option.field_ids);
            if (fields.some((f) => !allowed.has(f.field_id))) throw new AgentError("A field doesn't belong to that sign-in method");
        }
        const missing = req.fields.filter((f) => f.required && (!req.options.length || req.options.find((o) => o.id === selected)?.field_ids.includes(f.id)))
            .filter((f) => !fields.some((x) => x.field_id === f.id && x.value));
        if (missing.length) throw new AgentError(`Fill in ${missing.map((m) => m.label).join(", ")}`);
        pending.resolve({ kind: "signin", action: "submit", fields, selected_option: selected });
        return { ok: true };
    }

    // The server's own backend for a provider.
    private backend(provider: string): NativeBackend {
        const b = this.deps.backends.get(provider as NativeProvider);
        if (!b) throw new AgentError(`${label(provider)} isn't configured on this server`);
        return b;
    }

    // The backend an agent (or a new one) runs on: the server's provider
    // account (keyId null) or the user's own key. A key that was removed or
    // turned off is an error — the agent is never moved to the server's account.
    async backendOn(userId: string, provider: NativeProvider, keyId: string | null): Promise<NativeBackend> {
        if (!keyId) return this.backend(provider);
        const { keys, ownBackend } = this.deps;
        if (!keys || !ownBackend) throw new AgentError("Own API keys can't run provider agents on this server");
        const key = await keys.ownKey(userId, keyId);
        if (!key) {
            throw new AgentError("The API key this agent runs on was removed or turned off. Turn it back on in Settings → API keys, or edit the agent and pick another “Runs on”.", 409);
        }
        if (keyProvider(key.row) !== provider) throw new AgentError(`"${key.row.label}" isn't a ${label(provider)} key`);
        const stamp = new Date(key.row.updated_at).getTime();
        const hit = this.ownBackends.get(key.row.id);
        if (hit && hit.stamp === stamp) return hit.backend;
        const backend = ownBackend(provider, { id: key.row.id, apiKey: key.apiKey, baseUrl: key.row.base_url, models: key.row.models, stamp });
        this.ownBackends.set(key.row.id, { stamp, backend });
        while (this.ownBackends.size > OWN_KEY_CACHE_MAX) this.ownBackends.delete(this.ownBackends.keys().next().value!);
        return backend;
    }

    backendForAgent(agent: NativeAgentRow): Promise<NativeBackend> {
        return this.backendOn(agent.user_id, agent.provider, agent.key_id ?? null);
    }

    // Per provider: whether the server's account and which of the user's own
    // keys can run its agents.
    async accounts(userId: string): Promise<Map<NativeProvider, ProviderAccounts>> {
        const own = this.deps.keys && this.deps.ownBackend ? await this.deps.keys.listOwnKeys(userId).catch(() => []) : [];
        const out = new Map<NativeProvider, ProviderAccounts>();
        for (const p of PROVIDERS) {
            const keys = own.filter((k) => keyProvider(k) === p).map((k) => ({ id: k.id, label: k.label, models: p === "deepseek" && k.models.length ? k.models : null }));
            const app = this.deps.backends.has(p);
            if (app || keys.length) out.set(p, { app, keys });
        }
        return out;
    }

    // The user's model-source preference (null: none, or no preferences here).
    private preference(userId: string): Promise<ModelPreference | null> {
        return this.deps.keys?.preference(userId).catch(() => null) ?? Promise.resolve(null);
    }

    // The account a new agent goes on when the form doesn't say: the user's
    // own key if their models come from their own keys, else the server's.
    private defaultAccount(pref: ModelPreference | null, acc: ProviderAccounts): string | null {
        if (pref?.source === "byok" || !acc.app) {
            const preferred = acc.keys.find((k) => k.id === pref?.defaultKeyId) ?? acc.keys[0];
            if (preferred) return preferred.id;
        }
        return acc.app ? null : (acc.keys[0]?.id ?? null);
    }

    // The account named in a request: key_id "app"/null = the server's, a key
    // id = that own key; missing = the default.
    private async accountFrom(userId: string, provider: NativeProvider, raw: unknown): Promise<string | null> {
        const [accounts, pref] = await Promise.all([this.accounts(userId), this.preference(userId)]);
        const acc = accounts.get(provider);
        if (!acc) throw new AgentError(`${label(provider)} isn't configured on this server — add your own ${label(provider)} API key in Settings → API keys to use it`);
        const keyId = raw === undefined ? this.defaultAccount(pref, acc) : accountId(raw);
        if (keyId === null) {
            if (!acc.app) throw new AgentError(`${label(provider)} isn't configured on this server — pick one of your own keys`);
            if (isOnlyOwn(pref)) throw new AgentError("You chose to use only your own API keys — pick one of your keys for this agent", 403);
            return null;
        }
        if (!acc.keys.some((k) => k.id === keyId)) throw new AgentError(`That key can't run ${label(provider)} agents — pick a ${label(provider)} key that's turned on`);
        return keyId;
    }

    // The switched-on provider, falling back to the first available one.
    async activeProvider(userId: string, known?: Map<NativeProvider, ProviderAccounts>): Promise<NativeProvider | null> {
        const [available, saved] = await Promise.all([known ?? this.accounts(userId), this.deps.repo.activeProvider(userId)]);
        if (saved && available.has(saved)) return saved;
        return [...available.keys()][0] ?? null;
    }

    async overview(userId: string, email?: string) {
        const [accounts, pref, agents] = await Promise.all([this.accounts(userId), this.preference(userId), this.deps.repo.list(userId)]);
        const active = await this.activeProvider(userId, accounts);
        const keyLabel = new Map([...accounts.values()].flatMap((a) => a.keys.map((k) => [k.id, k.label] as const)));
        const providers = [];
        for (const [p, acc] of accounts) {
            const defaultKeyId = this.defaultAccount(pref, acc);
            const b = acc.app ? this.backend(p) : await this.backendOn(userId, p, acc.keys[0].id).catch(() => null);
            if (!b) continue;
            providers.push({ id: p, label: b.label, models: b.models(), features: b.features, accounts: acc, defaultAccount: defaultKeyId ?? "app" });
        }
        const hasOwnKey = [...accounts.values()].some((a) => a.keys.length > 0);
        return {
            activeProvider: active,
            canWriteCode: codeFunctionsEnabled() && isOwner(email),
            // Linking a console agent on the server's provider accounts is for
            // the app owner only; on their own key, anyone can link their own.
            canImport: isOwner(email) || hasOwnKey,
            canImportOnApp: isOwner(email),
            onlyOwnKeys: isOnlyOwn(pref),
            providers,
            agents: agents.map((a) => ({
                ...this.dto(a),
                account: a.key_id ? "own" : "app",
                key_label: a.key_id ? keyLabel.get(a.key_id) ?? null : null,
                // A removed/turned-off key: the agent stays but can't run.
                key_missing: !!a.key_id && !keyLabel.has(a.key_id),
                active: a.provider === active && accounts.has(a.provider),
            })),
        };
    }

    async setActiveProvider(userId: string, provider: unknown) {
        if (!isProvider(provider)) throw new AgentError("Unknown provider");
        if (!(await this.accounts(userId)).has(provider)) this.backend(provider); // throws "isn't configured"
        await this.deps.repo.setActiveProvider(userId, provider);
        return this.overview(userId);
    }

    async get(userId: string, id: string): Promise<NativeAgentRow> {
        const agent = await this.deps.repo.get(id, userId);
        if (!agent) throw new AgentError("Agent not found", 404);
        return agent;
    }

    async create(userId: string, body: any) {
        const provider = body?.provider;
        if (!isProvider(provider)) throw new AgentError("Choose Claude, ChatGPT or DeepSeek");
        const keyId = await this.accountFrom(userId, provider, body?.key_id);
        const backend = await this.backendOn(userId, provider, keyId);
        const input = await this.validate(body, backend);
        if (input.provider !== (await this.activeProvider(userId))) {
            throw new AgentError(`Switch to ${backend.label} to create ${backend.label} agents`);
        }
        const remote = await backend.createAgent(spec(input), await this.toolsFor(userId, input, [], []));
        try {
            return this.dto(await this.deps.repo.create(userId, input, remote.remoteId, remote.version, false, keyId));
        } catch (err) {
            await backend.removeAgent(remote.remoteId).catch(() => {});
            throw err;
        }
    }

    async update(userId: string, id: string, body: any) {
        const existing = await this.get(userId, id);
        // "Runs on" changed: the agent moves to the other account.
        const switching = body?.key_id !== undefined && accountId(body.key_id) !== (existing.key_id ?? null);
        if (existing.imported) {
            if (switching) throw new AgentError("A linked agent stays on the account it was linked from. Link it again from the other account instead.");
            return this.updateImported(userId, existing, body);
        }
        if (switching) return this.moveAccount(userId, existing, body);
        const backend = await this.backendForAgent(existing);
        const input = await this.validate({ ...body, provider: existing.provider }, backend);
        if (!existing.remote_agent_id) throw new AgentError("This agent has no provider copy; delete it and create it again");
        const [http, code] = await Promise.all([this.deps.repo.listFunctions(id), this.deps.repo.listCodeFunctions(id)]);
        if (input.knowledge_base && [...http, ...code].some((f) => f.name === KB_TOOL)) throw new AgentError(`A function is already named "${KB_TOOL}"`);
        const { version } = await backend.updateAgent(existing.remote_agent_id, spec(input), await this.toolsFor(userId, input, http, code));
        const updated = await this.deps.repo.update(id, userId, input, version ?? existing.remote_version);
        if (!updated) throw new AgentError("Agent not found", 404);
        return this.dto(updated);
    }

    // Moves an agent between the server's account and the user's own key (or
    // between two keys). The provider copy lives in one account, so a new one
    // is made in the target account with the same settings and functions; the
    // old copy and its sessions are removed when they can still be reached
    // (not when the old key was deleted). Chats keep their history here but
    // start a fresh provider session on their next message.
    private async moveAccount(userId: string, existing: NativeAgentRow, body: any) {
        const keyId = await this.accountFrom(userId, existing.provider, body.key_id);
        const target = await this.backendOn(userId, existing.provider, keyId);
        const input = await this.validate({ ...body, provider: existing.provider }, target);
        // The old backend is looked up before the move: null when its key is gone.
        const [[http, code], oldSessions, old] = await Promise.all([
            this.functionsOf(existing.id),
            this.deps.repo.remoteSessions(existing.id),
            this.backendForAgent(existing).catch(() => null),
        ]);
        if (input.knowledge_base && [...http, ...code].some((f) => f.name === KB_TOOL)) throw new AgentError(`A function is already named "${KB_TOOL}"`);
        const oldRemoteId = existing.remote_agent_id;
        const remote = await target.createAgent(spec(input), await this.toolsFor(userId, input, http, code));
        let moved: NativeAgentRow;
        try {
            const row = await this.deps.repo.moveAccount(existing.id, userId, input, keyId, remote.remoteId, remote.version);
            if (!row) throw new AgentError("Agent not found", 404);
            moved = row;
        } catch (err) {
            await target.removeAgent(remote.remoteId).catch(() => {});
            throw err;
        }
        if (old) await removeRemote(old, oldSessions, oldRemoteId);
        return this.dto(moved);
    }

    // ── agents made in the provider's console ──
    // Linked, not copied: Owl Bot never changes or deletes them there. On the
    // server's provider account it's owner only, because any id there would
    // otherwise let a user borrow another account's agent. On a user's own
    // key the provider only shows agents in their own account.

    async importAgent(userId: string, email: string | undefined, body: any) {
        const provider = body?.provider;
        if (!isProvider(provider)) throw new AgentError("Choose Claude or ChatGPT");
        let raw = body?.key_id;
        if (!isOwner(email)) {
            // Anyone else links only from their own account.
            if (raw === undefined) raw = (await this.accounts(userId)).get(provider)?.keys[0]?.id ?? null;
            if (accountId(raw) === null) {
                throw new AgentError(`Only the app owner can link agents from the server's provider account. Add your own ${label(provider)} API key in Settings → API keys to link agents from your account.`, 403);
            }
        }
        const keyId = await this.accountFrom(userId, provider, raw);
        const backend = await this.backendOn(userId, provider, keyId);
        if (!backend.features.import || !backend.importAgent) throw new AgentError(`${backend.label} agents can't be linked — create one here instead`);
        if (provider !== (await this.activeProvider(userId))) throw new AgentError(`Switch to ${backend.label} to link ${backend.label} agents`);
        const remoteId = str(body?.remote_agent_id, 128, "Agent ID", true);
        if (!REMOTE_ID_RE.test(remoteId)) throw new AgentError("That doesn't look like an agent ID");
        if (await this.deps.repo.findByRemote(provider, remoteId, keyId ? userId : undefined)) throw new AgentError("That agent is already linked in Owl Bot", 409);

        const remote = await this.readRemote(backend, remoteId);
        const input: NativeAgentInput = {
            provider,
            icon: str(body?.icon, 8, "Icon") || "🔗",
            knowledge_base: false,
            ...fromRemote(remote, "Imported agent"),
            // OpenAI picks the sandbox per session, so the importer chooses it.
            code_sandbox: provider === "openai" ? !!body?.code_sandbox : remote.code_sandbox,
        };
        return this.dto(await this.deps.repo.create(userId, input, remote.remoteId, remote.version, true, keyId));
    }

    // Pulls the latest name, instructions and tools from the provider.
    async refreshImported(userId: string, id: string) {
        const agent = await this.get(userId, id);
        if (!agent.imported || !agent.remote_agent_id) throw new AgentError("Only linked agents can be refreshed");
        const remote = await this.readRemote(await this.backendForAgent(agent), agent.remote_agent_id);
        const updated = await this.deps.repo.update(id, userId, {
            ...agent,
            ...fromRemote(remote, agent.name),
            code_sandbox: agent.provider === "openai" ? agent.code_sandbox : remote.code_sandbox,
        }, remote.version);
        return this.dto(updated!);
    }

    private async readRemote(backend: NativeBackend, remoteId: string) {
        let remote;
        try {
            remote = await backend.importAgent!(remoteId);
        } catch (err: any) {
            if (Number(err?.status) === 404) throw new AgentError(`No ${backend.label} agent with that ID in this account`, 404);
            throw err;
        }
        // Agents Owl Bot created for its users can't be linked again by id.
        if (remote.metadata?.app === "owlbot") throw new AgentError("That agent was created by Owl Bot for a user, so it can't be linked", 403);
        if (remote.archived) throw new AgentError("That agent is archived in the provider's console");
        return remote;
    }

    // Only what lives in Owl Bot can change: the icon, and for ChatGPT agents
    // the per-session sandbox. Name, instructions and tools are edited in the
    // provider's console, then pulled in with refresh.
    private async updateImported(userId: string, agent: NativeAgentRow, body: any) {
        const updated = await this.deps.repo.update(agent.id, userId, {
            ...agent,
            icon: str(body?.icon, 8, "Icon") || agent.icon,
            code_sandbox: agent.provider === "openai" && typeof body?.code_sandbox === "boolean" ? body.code_sandbox : agent.code_sandbox,
        }, agent.remote_version);
        return this.dto(updated!);
    }

    async delete(userId: string, id: string) {
        const agent = await this.get(userId, id);
        // On a removed key the provider copy can't be reached; only ours goes.
        const backend = await this.backendForAgent(agent).catch(() => null);
        if (backend) {
            // Best effort: the local agent goes even if the provider copy is
            // already gone or the provider is unreachable.
            // A linked agent belongs to the console; only our link goes.
            await removeRemote(backend, await this.deps.repo.remoteSessions(agent.id), agent.imported ? null : agent.remote_agent_id);
        }
        await this.deps.repo.delete(id, userId);
    }

    // ── chatting ──

    // The native agent a chat belongs to (or will belong to: the first message
    // of a new chat started from the agent's card). Throws when the agent is
    // disabled because the other provider is switched on.
    async agentForSession(sessionId: string, userId: string, requestedId?: string): Promise<{ agent: NativeAgentRow; remoteSessionId: string | null } | null> {
        const link = await this.deps.repo.sessionLink(sessionId, userId);
        if (!link) return null;
        let agentId = link.native_agent_id;
        if (!agentId && requestedId && !link.agent_id && !link.has_messages) {
            await this.get(userId, requestedId); // ownership check
            await this.deps.repo.attachSession(sessionId, userId, requestedId);
            agentId = requestedId;
        }
        if (!agentId) return null;
        const agent = await this.get(userId, agentId);
        await this.requireActive(userId, agent);
        return { agent, remoteSessionId: link.remote_session_id };
    }

    // Throws (409) when the agent's provider isn't the one switched on, and
    // (403) for an agent on the server's account when the user chose to use
    // only their own keys.
    async requireActive(userId: string, agent: NativeAgentRow): Promise<void> {
        const [active, pref] = await Promise.all([this.activeProvider(userId), this.preference(userId)]);
        if (agent.provider !== active) {
            const name = label(agent.provider);
            throw new AgentError(`"${agent.name}" is a ${name} agent. Switch to ${name} on the Provider agents page to use it.`, 409);
        }
        if (!agent.key_id && isOnlyOwn(pref)) {
            throw new AgentError(`"${agent.name}" runs on the app's ${label(agent.provider)} account, and you chose to use only your own API keys. Edit the agent and set “Runs on” to My key.`, 403);
        }
    }

    // One prompt in its own chat (a pipeline step). The chat is linked to the
    // agent so its provider session is cleaned up when the agent is deleted.
    async runOnce(agent: NativeAgentRow, userId: string, sessionId: string, prompt: string, signal: AbortSignal): Promise<{ text: string; error: string | null }> {
        await this.requireActive(userId, agent);
        await this.deps.repo.attachSession(sessionId, userId, agent.id);
        const message = { type: "message", role: "user", content: [{ type: "text", text: prompt }] } as LLMMessage;
        // Nobody is watching a pipeline step, so browser approvals are cancelled.
        const r = await collectReply(this.llmFor(agent, null, false).chatStream([message], userId, sessionId, "", signal));
        return { text: r.text.trim(), error: r.error ?? (r.cancelled ? "The step took too long and was stopped." : null) };
    }

    // An ILLM for one chat turn, so the chat route, usage tracking and history
    // work exactly as they do for normal chats.
    // On the user's own key the turn is theirs to pay: it's recorded as such
    // and doesn't count toward the plan.
    llmFor(agent: NativeAgentRow, remoteSessionId: string | null, interactive = true): ILLM {
        return new UsageTrackingLLM(new NativeAgentLLM(this, agent, remoteSessionId, interactive), this.deps.usage, agent.key_id ? { keyId: agent.key_id } : null);
    }

    get messages() { return this.deps.messageService; }
    saveAgentFile(userId: string, sessionId: string, filename: string, mime: string, data: Buffer): Promise<GeneratedFileDto> {
        if (!this.deps.files) throw new Error("Files from provider agents can't be kept on this server");
        return this.deps.files.saveFile(userId, sessionId, filename, mime, data);
    }
    setRemoteSession(sessionId: string, remoteId: string) { return this.deps.repo.setRemoteSession(sessionId, remoteId); }

    // Tools our server answers for the agent: the knowledge base search plus
    // the agent's enabled HTTP and code functions. The provider only gets
    // their names, descriptions and parameters; they run here.
    async toolsFor(userId: string, a: Pick<NativeAgentInput, "knowledge_base">, http: AgentFunctionRow[], code: AgentCodeFunctionRow[]): Promise<NativeTool[]> {
        const defs: ToolDefinition[] = [];
        if (a.knowledge_base) defs.push(createVectorSearchTool(this.deps.vectorDb, this.deps.embed));
        for (const fn of http) if (fn.enabled) defs.push(httpFunctionTool(fn));
        if (codeFunctionsEnabled()) for (const fn of code) if (fn.enabled) defs.push(codeFunctionTool(fn));
        return defs.map((d) => ({
            name: d.name,
            description: d.description,
            parameters: d.parameters as unknown as Record<string, unknown>,
            run: async (args) => {
                const db = await this.deps.messageService.rawDb();
                const out = await d.execute(args, { db: db as any, userId });
                const text = typeof out === "string" ? out : JSON.stringify(out);
                return text.length > MAX_TOOL_OUTPUT_CHARS ? text.slice(0, MAX_TOOL_OUTPUT_CHARS) + "\n…[truncated]" : text;
            },
        }));
    }

    // Tools for a saved agent, as stored.
    async agentTools(userId: string, agent: NativeAgentRow): Promise<NativeTool[]> {
        const [http, code] = await Promise.all([this.deps.repo.listFunctions(agent.id), this.deps.repo.listCodeFunctions(agent.id)]);
        return this.toolsFor(userId, agent, http, code);
    }

    // ── functions ──
    // Every change is pushed to the provider first (the agent's tool list
    // lives there too) and saved here only once the provider accepted it.

    async listFunctions(userId: string, email: string | undefined, agentId: string) {
        await this.get(userId, agentId);
        const [http, code] = await Promise.all([this.deps.repo.listFunctions(agentId), this.deps.repo.listCodeFunctions(agentId)]);
        return {
            functions: http.map(functionDto), codeFunctions: code.map(codeFunctionDto), canWriteCode: codeFunctionsEnabled() && isOwner(email),
            // Why Python functions aren't offered, so the UI can say so.
            codeAccess: { enabled: codeFunctionsEnabled(), email: email ?? null },
        };
    }

    // The agent, if its functions are managed here (not for linked agents).
    private async toolsEditable(userId: string, agentId: string): Promise<NativeAgentRow> {
        const agent = await this.get(userId, agentId);
        if (agent.imported) throw new AgentError("Linked agents' tools are managed in the provider's console");
        return agent;
    }

    private async pushTools(userId: string, agent: NativeAgentRow, http: AgentFunctionRow[], code: AgentCodeFunctionRow[]) {
        if (!agent.remote_agent_id) throw new AgentError("This agent has no provider copy; delete it and create it again");
        const backend = await this.backendForAgent(agent);
        const { version } = await backend.updateAgent(agent.remote_agent_id, spec(agent), await this.toolsFor(userId, agent, http, code));
        await this.deps.repo.setRemoteVersion(agent.id, version);
    }

    private assertNameFree(agent: NativeAgentRow, name: string, http: AgentFunctionRow[], code: AgentCodeFunctionRow[], ignoreId?: string) {
        if (name === KB_TOOL) throw new AgentError(`"${KB_TOOL}" is reserved for the documents search`);
        if ([...http, ...code].some((f) => f.name === name && f.id !== ignoreId)) throw new AgentError(`This agent already has a function named "${name}"`);
    }

    private async functionsOf(agentId: string) {
        return Promise.all([this.deps.repo.listFunctions(agentId), this.deps.repo.listCodeFunctions(agentId)]);
    }

    async createFunction(userId: string, agentId: string, body: any) {
        const agent = await this.toolsEditable(userId, agentId);
        const input = this.deps.agents.normalizeFunction(body, null);
        await this.publicUrl(input.url);
        const [http, code] = await this.functionsOf(agentId);
        this.assertNameFree(agent, input.name, http, code);
        const pending = { ...input, id: "pending", agent_id: agentId, created_at: new Date() } as AgentFunctionRow;
        await this.pushTools(userId, agent, [...http, pending], code);
        return functionDto(await this.deps.repo.createFunction(agentId, input));
    }

    async updateFunction(userId: string, agentId: string, fnId: string, body: any) {
        const agent = await this.toolsEditable(userId, agentId);
        const existing = await this.deps.repo.getFunction(agentId, fnId);
        if (!existing) throw new AgentError("Function not found", 404);
        const input = this.deps.agents.normalizeFunction(body, existing);
        await this.publicUrl(input.url);
        const [http, code] = await this.functionsOf(agentId);
        this.assertNameFree(agent, input.name, http, code, fnId);
        await this.pushTools(userId, agent, http.map((f) => (f.id === fnId ? { ...f, ...input } : f)), code);
        return functionDto((await this.deps.repo.updateFunction(agentId, fnId, input))!);
    }

    async deleteFunction(userId: string, agentId: string, fnId: string) {
        const agent = await this.toolsEditable(userId, agentId);
        const [http, code] = await this.functionsOf(agentId);
        if (!http.some((f) => f.id === fnId)) throw new AgentError("Function not found", 404);
        await this.pushTools(userId, agent, http.filter((f) => f.id !== fnId), code);
        await this.deps.repo.deleteFunction(agentId, fnId);
    }

    async testFunction(userId: string, agentId: string, body: any) {
        await this.get(userId, agentId);
        const existing = typeof body?.functionId === "string" ? await this.deps.repo.getFunction(agentId, body.functionId) : null;
        const fn = this.deps.agents.normalizeFunction(body?.function ?? {}, existing);
        await this.publicUrl(fn.url);
        try {
            return await callHttpFunction(fn, typeof body?.args === "object" && body.args ? body.args : {});
        } catch (err) {
            throw new AgentError(err instanceof Error ? err.message : "Request failed");
        }
    }

    private async publicUrl(url: string) {
        await assertPublicUrl(url.replace(/\{[^}]+\}/g, "x")).catch((e) => { throw new AgentError(e.message); });
    }

    // ── code functions (owner only, same rule as regular agents) ──
    private requireOwner(email?: string) {
        if (!codeFunctionsEnabled()) throw new AgentError("Code functions are turned off. Add your email to OWNER_EMAILS in the backend .env and restart.", 403);
        if (!isOwner(email)) throw new AgentError("Only the app owner can write or run code functions.", 403);
    }

    async createCodeFunction(userId: string, email: string | undefined, agentId: string, body: any) {
        this.requireOwner(email);
        const agent = await this.toolsEditable(userId, agentId);
        const input = this.deps.agents.normalizeCodeFunction(body, null);
        const [http, code] = await this.functionsOf(agentId);
        this.assertNameFree(agent, input.name, http, code);
        const pending = { ...input, id: "pending", agent_id: agentId, created_at: new Date(), updated_at: new Date() } as AgentCodeFunctionRow;
        await this.pushTools(userId, agent, http, [...code, pending]);
        return codeFunctionDto(await this.deps.repo.createCodeFunction(agentId, input));
    }

    async updateCodeFunction(userId: string, email: string | undefined, agentId: string, fnId: string, body: any) {
        this.requireOwner(email);
        const agent = await this.toolsEditable(userId, agentId);
        const existing = await this.deps.repo.getCodeFunction(agentId, fnId);
        if (!existing) throw new AgentError("Code function not found", 404);
        const input = this.deps.agents.normalizeCodeFunction({ ...existing, ...body }, existing);
        const [http, code] = await this.functionsOf(agentId);
        this.assertNameFree(agent, input.name, http, code, fnId);
        await this.pushTools(userId, agent, http, code.map((f) => (f.id === fnId ? { ...f, ...input } : f)));
        return codeFunctionDto((await this.deps.repo.updateCodeFunction(agentId, fnId, input))!);
    }

    // Deleting is allowed for the agent's owner even if code functions are off.
    async deleteCodeFunction(userId: string, agentId: string, fnId: string) {
        const agent = await this.toolsEditable(userId, agentId);
        const [http, code] = await this.functionsOf(agentId);
        if (!code.some((f) => f.id === fnId)) throw new AgentError("Code function not found", 404);
        await this.pushTools(userId, agent, http, code.filter((f) => f.id !== fnId));
        await this.deps.repo.deleteCodeFunction(agentId, fnId);
    }

    async testCodeFunction(userId: string, email: string | undefined, agentId: string, body: any) {
        this.requireOwner(email);
        await this.get(userId, agentId);
        const existing = typeof body?.functionId === "string" ? await this.deps.repo.getCodeFunction(agentId, body.functionId) : null;
        const fn = this.deps.agents.normalizeCodeFunction(body?.function ?? {}, existing);
        try {
            return await runPython(fn.code, typeof body?.args === "object" && body.args ? body.args : {}, decryptCodeSecrets(fn), fn.timeout_ms);
        } catch (err) {
            throw new AgentError(err instanceof Error ? err.message : "Couldn't run the function", 503);
        }
    }

    private async validate(b: any, backend: NativeBackend): Promise<NativeAgentInput> {
        const provider = backend.provider;
        const name = str(b?.name, 120, "Name", true);
        const model = str(b?.model, 100, "Model") || backend.models()[0];
        if (!backend.models().includes(model)) throw new AgentError(`Model "${model}" isn't available for ${backend.label} agents`);

        const rawServers: any[] = Array.isArray(b?.mcp_servers) ? b.mcp_servers : [];
        if (rawServers.length > MAX_MCP_SERVERS) throw new AgentError(`At most ${MAX_MCP_SERVERS} MCP servers`);
        const mcp_servers: NativeMcpServer[] = [];
        for (const s of rawServers) {
            const sname = str(s?.name, 64, "MCP server name", true);
            if (!MCP_NAME_RE.test(sname)) throw new AgentError(`MCP server name "${sname}" may only use letters, numbers, - and _`);
            if (mcp_servers.some((m) => m.name === sname)) throw new AgentError("MCP server names must be unique");
            const url = str(s?.url, 500, "MCP server URL", true);
            let parsed: URL;
            try {
                parsed = await assertPublicUrl(url);
            } catch (err) {
                throw new AgentError(err instanceof Error ? err.message : "Invalid MCP server URL");
            }
            if (parsed.protocol !== "https:") throw new AgentError("MCP server URLs must use https");
            mcp_servers.push({ name: sname, url: parsed.toString() });
        }

        return {
            provider,
            name,
            icon: str(b?.icon, 8, "Icon") || "🤖",
            description: str(b?.description, 500, "Description"),
            instructions: str(b?.instructions, 50_000, "Instructions"),
            model,
            web_search: !!b?.web_search,
            code_sandbox: !!b?.code_sandbox,
            knowledge_base: !!b?.knowledge_base,
            browser: this.browserFlag(backend, b?.browser),
            mcp_servers,
        };
    }

    private browserFlag(backend: NativeBackend, value: unknown): boolean {
        if (!value) return false;
        if (!backend.features.browser) throw new AgentError("The browser is only available for ChatGPT agents (OpenAI computer use)");
        return true;
    }

    private dto(a: NativeAgentRow) {
        const { user_id: _u, ...rest } = a;
        return rest;
    }
}

const spec = (a: NativeAgentInput | NativeAgentRow): NativeAgentSpec => ({
    name: a.name, description: a.description, instructions: a.instructions, model: a.model,
    web_search: a.web_search, code_sandbox: a.code_sandbox, knowledge_base: a.knowledge_base, browser: !!a.browser, mcp_servers: a.mcp_servers,
});

// Adapts one native agent to the ILLM interface the chat route uses. It saves
// the user's message and the reply in our chat history (so search, usage,
// reload and the sidebar work), and keeps the provider's session id so the
// conversation continues in the same remote session next turn.
class NativeAgentLLM implements ILLM {
    constructor(private svc: NativeAgentService, private agent: NativeAgentRow, private remoteSessionId: string | null, private interactive = true) {}

    getProvider() { return this.agent.provider; }
    getModel() { return this.agent.model; }
    getModels() { return [this.agent.model]; }
    supportsTools() { return true; }
    chat(): never { throw new Error("Native agents only support streaming chat"); }
    async summarizeChat(): Promise<string> { return ""; }

    async *chatStream(messages: LLMMessage[], userId: string, sessionId: string, _apiKey: string, signal: AbortSignal, _model?: string, _run?: ChatRunOptions): AsyncGenerator<LLMMessage, void, unknown> {
        const ms = this.svc.messages;
        let text = messageText(messages);
        let attachments: NativeAttachment[] = [];
        try {
            attachments = await attachmentsOf(messages);
        } catch (err) {
            yield { type: "error", message: err instanceof Error ? err.message : String(err) } as LLMMessage;
            return;
        }
        if (!text && !attachments.length) {
            yield { type: "error", message: "Send a message or attach a file." } as LLMMessage;
            return;
        }
        let backend: NativeBackend;
        try {
            backend = await this.svc.backendForAgent(this.agent);
        } catch (err) {
            yield { type: "error", message: err instanceof Error ? err.message : String(err) } as LLMMessage;
            return;
        }
        if (attachments.length && !backend.features.attachments) {
            // e.g. DeepSeek: say so instead of silently dropping them.
            text = [text, `[The user attached ${attachments.map((a) => `"${a.filename}"`).join(", ")}, but ${backend.label} agents can't open attachments yet]`].filter(Boolean).join("\n\n");
            attachments = [];
        }
        // Agents that run here (DeepSeek) get the earlier turns with each
        // message; hosted ones remember them in their own session.
        const history = backend.hostsSessions ? undefined : historyOf(await ms.loadMessages(sessionId, userId));
        await ms.runTransaction(sessionId, messages);

        // First message of the chat names it.
        const session = await ms.getSession(sessionId, userId);
        if (!session?.title || session.title === "New Chat") {
            const title = text.replace(/\s+/g, " ").slice(0, 60) + (text.length > 60 ? "…" : "");
            await ms.updateTitle(sessionId, userId, title);
            yield { type: "session_title", content: title } as LLMMessage;
        }

        let reply = "";
        let failed: string | null = null;
        const toolRows: LLMMessage[] = [];
        try {
            for await (const ev of backend.runTurn({
                chatSessionId: sessionId,
                history,
                remoteAgentId: this.agent.remote_agent_id!,
                remoteSessionId: this.remoteSessionId,
                spec: spec(this.agent),
                title: session?.title ?? text.slice(0, 60),
                text,
                attachments,
                tools: await this.svc.agentTools(userId, this.agent),
                signal,
                onSession: async (rid) => { this.remoteSessionId = rid; await this.svc.setRemoteSession(sessionId, rid); },
                approve: this.interactive ? (req) => this.svc.waitForApproval(userId, req, signal) : undefined,
            })) {
                switch (ev.type) {
                    case "text":
                        reply += ev.text;
                        yield { type: "message", role: "assistant", content: [{ type: "text", text: ev.text }] } as LLMMessage;
                        break;
                    case "tool_start": {
                        const args = ev.input === undefined ? "" : typeof ev.input === "string" ? ev.input : JSON.stringify(ev.input);
                        yield { type: "function_call", tool_call_id: ev.id, name: ev.name } as LLMMessage;
                        if (args) yield { type: "function_call_args", tool_call_id: ev.id, args } as unknown as LLMMessage;
                        toolRows.push({ role: "tool_call", type: "tool_call", tool_call_id: ev.id, name: ev.name, arguments: safeArgs(ev.input) } as LLMMessage);
                        break;
                    }
                    case "tool_end":
                        yield { type: "function_call_output", tool_call_id: ev.id, output: ev.output ?? "" } as LLMMessage;
                        if (!toolRows.some((r) => r.role === "tool_call" && r.tool_call_id === ev.id)) {
                            toolRows.push({ role: "tool_call", type: "tool_call", tool_call_id: ev.id, name: ev.name, arguments: {} } as LLMMessage);
                        }
                        toolRows.push({ role: "tool_call_output", type: "tool_call_output", tool_call_id: ev.id, output: ev.output ?? "" } as LLMMessage);
                        break;
                    case "usage":
                        yield usageIncrement(ev.usage, ev.model);
                        break;
                    case "file": {
                        // Kept like the assistant's Word/Excel files: a download card in
                        // the chat (also after reload), and sent on WhatsApp/Telegram.
                        const callId = `agent_file_${toolRows.length}_${Date.now().toString(36)}`;
                        let output: string;
                        try {
                            output = JSON.stringify({ generated_file: await this.svc.saveAgentFile(userId, sessionId, ev.filename, ev.mime, ev.data) });
                        } catch (err) {
                            console.error("[native-agents] couldn't keep an agent file:", err);
                            output = JSON.stringify({ error: `Couldn't keep "${ev.filename}"` });
                        }
                        yield { type: "function_call", tool_call_id: callId, name: AGENT_FILE_TOOL } as LLMMessage;
                        yield { type: "function_call_output", tool_call_id: callId, output } as LLMMessage;
                        toolRows.push({ role: "tool_call", type: "tool_call", tool_call_id: callId, name: AGENT_FILE_TOOL, arguments: { filename: ev.filename } } as LLMMessage);
                        toolRows.push({ role: "tool_call_output", type: "tool_call_output", tool_call_id: callId, output } as LLMMessage);
                        break;
                    }
                    case "approval_request": {
                        // Shown in the chat for the user to answer. Never includes typed values.
                        const r = ev.request;
                        yield { type: "approval_request", request: r } as unknown as LLMMessage;
                        toolRows.push({ role: "tool_call", type: "tool_call", tool_call_id: r.requestId, name: r.kind === "origin" ? "browser_permission" : "browser_sign_in",
                            arguments: { origin: r.origin, reason: r.reason } } as LLMMessage);
                        break;
                    }
                    case "approval_resolved":
                        yield { type: "approval_resolved", request_id: ev.requestId, outcome: ev.outcome } as unknown as LLMMessage;
                        toolRows.push({ role: "tool_call_output", type: "tool_call_output", tool_call_id: ev.requestId, output: ev.outcome } as LLMMessage);
                        break;
                    case "screenshot":
                        // Live only: screenshots are large, so they aren't saved in the history.
                        yield { type: "browser_screenshot", tool_call_id: ev.id, image: ev.image } as unknown as LLMMessage;
                        break;
                    case "error":
                        failed = providerError(ev.message, undefined, this.agent);
                        break;
                }
            }
        } catch (err) {
            if (!signal.aborted) failed = providerError(err instanceof Error ? err.message : String(err), Number((err as any)?.status) || undefined, this.agent);
        }

        // History: tool calls (paired with outputs) first, then the reply.
        const paired = toolRows.filter((r) => r.role !== "tool_call" || toolRows.some((o) => o.role === "tool_call_output" && o.tool_call_id === r.tool_call_id));
        const ordered = [...paired.filter((r) => r.role === "tool_call"), ...paired.filter((r) => r.role === "tool_call_output")];
        if (ordered.length) await ms.runTransaction(sessionId, ordered).catch((e) => console.error("[native-agents] couldn't save tool calls:", e));
        if (reply) {
            await ms.createLLMMessage(sessionId, {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: reply }],
                metadata: { provider: this.agent.provider, model: this.agent.model, native_agent: true, ...(signal.aborted ? { cancelled: true } : {}) },
            } as LLMMessage);
        }

        if (signal.aborted) {
            yield { type: "cancelled", content: [{ type: "aborted", text: "Request cancelled." }] } as unknown as LLMMessage;
            return;
        }
        if (failed && !reply) {
            yield { type: "error", message: failed } as LLMMessage;
            return;
        }
        yield { content: "", isDone: true } as unknown as LLMMessage;
    }
}

// A rejected API key, said plainly: which key to fix, and where. The
// provider's own text echoes part of the key, so it isn't shown.
export function providerError(message: string, status: number | undefined, agent: Pick<NativeAgentRow, "provider" | "key_id">): string {
    const auth = status === 401 || /incorrect api key|invalid[ _-]?api[ _-]?key|invalid x-api-key|authentication_error/i.test(message);
    if (!auth) return message;
    const name = label(agent.provider);
    return agent.key_id
        ? `${name} rejected your API key for this agent. Check or replace it in Settings → API keys.`
        : `${name} rejected the server's API key (${PROVIDER_INFO[agent.provider].envKey}). The app owner needs to put a valid key in the backend .env and restart it.`;
}

// The images and files on the user's new message, read into memory for the
// provider (URLs go through the guarded fetcher, like any user-given URL).
export async function attachmentsOf(messages: LLMMessage[], fetchImpl: typeof fetch = publicFetch as unknown as typeof fetch): Promise<NativeAttachment[]> {
    const out: NativeAttachment[] = [];
    const add = (a: NativeAttachment) => {
        if (out.length >= ATTACHMENT_LIMITS.maxFiles) throw new Error(`Attach up to ${ATTACHMENT_LIMITS.maxFiles} files at a time`);
        if (a.data.length > ATTACHMENT_LIMITS.maxBytes) throw new Error(`"${a.filename}" is over ${ATTACHMENT_LIMITS.maxBytes / 1024 / 1024} MB`);
        out.push(a);
    };
    const download = async (url: string, name: string) => {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`Couldn't read the attachment "${name}"`);
        const declared = Number(res.headers.get("content-length") ?? 0);
        if (declared > ATTACHMENT_LIMITS.maxBytes) throw new Error(`"${name}" is over ${ATTACHMENT_LIMITS.maxBytes / 1024 / 1024} MB`);
        return { data: Buffer.from(await res.arrayBuffer()), mime: (res.headers.get("content-type") ?? "").split(";")[0].trim() };
    };
    // Downloads run together; the limits are checked in message order.
    const pending: Promise<NativeAttachment>[] = [];
    for (const m of messages) {
        if (m.role !== "user" || !Array.isArray(m.content)) continue;
        for (const p of m.content as any[]) {
            if (p?.type === "input_base64_image" && p.source?.data) {
                pending.push(Promise.resolve({ kind: "image", filename: "image", mime: String(p.source.media_type ?? "image/png"), data: Buffer.from(String(p.source.data), "base64") }));
            } else if (p?.type === "input_url_image" && p.image_url?.url) {
                pending.push(download(String(p.image_url.url), "image")
                    .then((got) => ({ kind: "image", filename: "image", mime: got.mime.startsWith("image/") ? got.mime : "image/png", data: got.data })));
            } else if (p?.type === "input_file" && p.fileUrl) {
                const name = safeName(String(p.fileName ?? p.file_id ?? "file"));
                const ext = (p.fileExtension ?? name.split(".").pop() ?? "").toLowerCase().replace(/^\./, "");
                pending.push(download(String(p.fileUrl), name)
                    .then((got) => ({ kind: "file", filename: name, mime: ext === "pdf" ? "application/pdf" : got.mime || "application/octet-stream", data: got.data })));
            }
        }
    }
    if (pending.length > ATTACHMENT_LIMITS.maxFiles) throw new Error(`Attach up to ${ATTACHMENT_LIMITS.maxFiles} files at a time`);
    for (const a of await Promise.all(pending)) add(a);
    return out;
}

// Earlier turns as plain text, for agents that run on this server.
function historyOf(messages: LLMMessage[]): { role: "user" | "assistant"; text: string }[] {
    const out: { role: "user" | "assistant"; text: string }[] = [];
    for (const m of messages) {
        if (m.type !== "message" || (m.role !== "user" && m.role !== "assistant")) continue;
        const text = messageText([m]);
        if (text) out.push({ role: m.role, text });
    }
    return out;
}

function messageText(messages: LLMMessage[]): string {
    const parts: string[] = [];
    for (const m of messages) {
        if (typeof m.content === "string") parts.push(m.content);
        else if (Array.isArray(m.content)) for (const c of m.content as any[]) if ((c?.type === "text" || c?.type === "input_text" || c?.type === "output_text") && c.text) parts.push(c.text);
    }
    return parts.join("\n\n").trim();
}

function safeArgs(input: unknown): Record<string, unknown> {
    if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>;
    if (typeof input === "string") {
        try { const v = JSON.parse(input); if (v && typeof v === "object") return v; } catch { /* not JSON */ }
        return { input };
    }
    return {};
}

// The agent's fields that come from the provider's copy (linking / refreshing).
function fromRemote(remote: { name: string; description: string; instructions: string; model: string; web_search: boolean; browser: boolean; mcp_servers: NativeAgentInput["mcp_servers"] }, fallbackName: string) {
    return {
        name: (remote.name || fallbackName).slice(0, 120),
        description: remote.description.slice(0, 500),
        instructions: remote.instructions.slice(0, 50_000),
        model: remote.model.slice(0, 100),
        web_search: remote.web_search,
        browser: remote.browser,
        mcp_servers: remote.mcp_servers.slice(0, MAX_MCP_SERVERS),
    };
}

// Best effort: removes a provider copy and its sessions, a few at a time.
async function removeRemote(backend: NativeBackend, sessions: string[], remoteAgentId: string | null) {
    for (let i = 0; i < sessions.length; i += 6) {
        await Promise.allSettled(sessions.slice(i, i + 6).map((rs) => backend.removeSession(rs)
            .catch((e) => console.warn(`[native-agents] couldn't remove session ${rs}:`, e?.message ?? e))));
    }
    if (remoteAgentId) {
        await backend.removeAgent(remoteAgentId).catch((e) => console.warn(`[native-agents] couldn't remove agent ${remoteAgentId}:`, e?.message ?? e));
    }
}
