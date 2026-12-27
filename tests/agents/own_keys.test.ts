import { describe, it } from "node:test";
import assert from "node:assert/strict";

process.env.AGENT_SECRETS_KEY ??= "test-secrets-key-for-own-keys";
process.env.OWNER_EMAILS = "owner@example.com";

import { ModelRegistry } from "../../src/service/model_registry";
import { encryptSecret } from "../../src/service/agents/secrets";
import { NativeAgentService, providerError } from "../../src/service/native_agents/native_agent_service";
import { keyProvider } from "../../src/service/native_agents/native_types";
import { FakeLLM } from "./fakes";

const U = "user-1";

function platformLLM(name: string, models: string[]) {
    const llm = new FakeLLM(() => ({ text: "hi" }), name) as any;
    llm.getModel = () => models[0];
    llm.getModels = () => models;
    llm.getProvider = () => name;
    return llm;
}

function keyRow(id: string, over: Record<string, unknown> = {}) {
    return {
        id, user_id: U, kind: "openai_compatible", label: `Key ${id}`, base_url: "https://openrouter.ai/api/v1",
        api_key_enc: encryptSecret("sk-test-1234567890"), key_hint: "••••7890", models: ["llama-3"], default_model: "llama-3",
        enabled: true, last_verified_at: null, last_error: null, created_at: new Date(0), updated_at: new Date(0), ...over,
    };
}

function registry(keys: any[] = []) {
    const repo = {
        list: async (u: string) => keys.filter((k) => k.user_id === u),
        get: async (u: string, id: string) => keys.find((k) => k.user_id === u && k.id === id) ?? null,
        recordError: async () => {},
    };
    const reg = new ModelRegistry({
        platform: new Map([["openai", platformLLM("openai", ["gpt-app"])]]) as any,
        defaultProvider: "openai" as any,
        repo: repo as any, usage: {} as any, messageService: {} as any, tools: {} as any,
    });
    return { reg, keys };
}

describe("app models by default, own keys when picked", () => {
    it("uses the app's default model when nothing was picked", async () => {
        const { reg } = registry([keyRow("k1")]);
        const r = await reg.resolve(U);
        assert.equal(r.provider, "openai");
        assert.equal(r.byok, false);
        const list = await reg.listFor(U);
        assert.equal(list.defaultProvider, "openai");
        // Both are offered: the app's models first, then the user's keys.
        assert.deepEqual(list.providers.map((p) => [p.id, p.byok]), [["openai", false], ["key:k1", true]]);
    });

    it("uses the user's key wherever they picked it", async () => {
        const { reg } = registry([keyRow("k1"), keyRow("k2")]);
        const r = await reg.resolve(U, "key:k2", "llama-3", true);
        assert.equal(r.provider, "key:k2");
        assert.equal(r.byok, true);
        assert.equal((await reg.resolve(U, "openai", "gpt-app", true)).provider, "openai");
    });

    it("refuses a missing or turned-off key when asked for exactly, and falls back to the app otherwise", async () => {
        const { reg } = registry([keyRow("k1", { enabled: false })]);
        await assert.rejects(reg.resolve(U, "key:k1", null, true), /removed or turned off/);
        await assert.rejects(reg.validateChoice(U, "key:gone", null), /removed or turned off/);
        // A stored choice that went stale (an old agent, WhatsApp): the app's default model.
        const r = await reg.resolve(U, "key:k1", "llama-3");
        assert.deepEqual([r.provider, r.model], ["openai", "gpt-app"]);
        // A turned-off key isn't offered.
        assert.deepEqual((await reg.listFor(U)).providers.map((p) => p.id), ["openai"]);
    });
});

describe("provider agents on the user's own key", () => {
    function setup(opts: { keys?: any[]; appBackend?: boolean } = {}) {
        const rows: any[] = [];
        const built: { provider: string; keyId: string }[] = [];
        const keys = opts.keys ?? [keyRow("ka", { kind: "anthropic", base_url: null, label: "My Claude" })];
        const backend = (tag: string) => ({
            provider: "anthropic", label: "Claude", hostsSessions: true, tag,
            features: { web: "search", sandbox: "container", browser: false, import: true },
            models: () => ["claude-sonnet-5-5"],
            createAgent: async () => ({ remoteId: `agent_${tag}`, version: 1 }),
            importAgent: async (id: string) => ({ remoteId: id, version: 1, name: "Mine", description: "", instructions: "", model: "claude-sonnet-5-5", web_search: false, code_sandbox: false, browser: false, mcp_servers: [], metadata: {}, archived: false }),
            removeAgent: async () => {}, removeSession: async () => {},
        });
        const repo = {
            activeProvider: async () => "anthropic",
            list: async () => rows,
            findByRemote: async () => null,
            create: async (u: string, a: any, remoteId: string, version: number | null, imported = false, keyId: string | null = null) => { const row = { ...a, id: `n${rows.length + 1}`, user_id: u, remote_agent_id: remoteId, remote_version: version, imported, key_id: keyId }; rows.push(row); return row; },
            get: async (id: string, u: string) => rows.find((r) => r.id === id && r.user_id === u) ?? null,
            sessionLink: async () => ({ native_agent_id: "n1", remote_session_id: null, agent_id: null, has_messages: true }),
        };
        const keySource = {
            listOwnKeys: async () => keys.filter((k) => k.enabled),
            ownKey: async (_u: string, id: string) => { const row = keys.find((k) => k.id === id && k.enabled); return row ? { row, apiKey: "sk-own" } : null; },
        };
        const svc = new NativeAgentService({
            repo: repo as any,
            backends: new Map(opts.appBackend === false ? [] : [["anthropic", backend("app") as any]]),
            messageService: {} as any, usage: {} as any, vectorDb: {} as any, embed: {} as any, agents: {} as any,
            keys: keySource as any,
            ownBackend: (provider, key) => { built.push({ provider, keyId: key.id }); return backend(`own_${key.id}`) as any; },
        });
        return { svc, rows, keys, built };
    }

    it("knows which keys can run which provider's agents", () => {
        assert.equal(keyProvider({ kind: "anthropic", base_url: null }), "anthropic");
        assert.equal(keyProvider({ kind: "openai", base_url: null }), "openai");
        assert.equal(keyProvider({ kind: "openai_compatible", base_url: "https://api.deepseek.com/v1" }), "deepseek");
        assert.equal(keyProvider({ kind: "openai_compatible", base_url: "https://openrouter.ai/api/v1" }), null);
    });

    it("uses the app's account by default, and the user's key when they pick it", async () => {
        const { svc, rows, built } = setup();
        await svc.create(U, { provider: "anthropic", name: "A" });
        await svc.create(U, { provider: "anthropic", name: "B", key_id: "ka" });
        assert.deepEqual(rows.map((r) => r.key_id), [null, "ka"]);
        assert.equal(rows[1].remote_agent_id, "agent_own_ka");
        assert.deepEqual(built, [{ provider: "anthropic", keyId: "ka" }]);
        const o: any = await svc.overview(U);
        assert.equal(o.providers[0].defaultAccount, "app");
    });

    it("works with only an own key when the server has no account for that provider", async () => {
        const { svc, rows } = setup({ appBackend: false });
        const o: any = await svc.overview(U);
        assert.deepEqual(o.providers.map((p: any) => [p.id, p.accounts.app, p.defaultAccount]), [["anthropic", false, "ka"]]);
        await svc.create(U, { provider: "anthropic", name: "A" });
        assert.equal(rows[0].key_id, "ka");
        await assert.rejects(svc.create(U, { provider: "anthropic", name: "B", key_id: "app" }), /isn't configured on this server/);
    });

    it("errors (and never switches to the server's account) when the key is removed", async () => {
        const { svc, rows, keys } = setup();
        await svc.create(U, { provider: "anthropic", name: "A", key_id: "ka" });
        keys[0].enabled = false;
        await assert.rejects(svc.backendForAgent(rows[0]), /was removed or turned off/);
        const o: any = await svc.overview(U);
        assert.equal(o.agents[0].key_missing, true);
    });

    it("lets any user link console agents from their own account, not the server's", async () => {
        const { svc, rows } = setup();
        await assert.rejects(svc.importAgent(U, "someone@example.com", { provider: "anthropic", remote_agent_id: "agent_1", key_id: "app" }), /Only the app owner/);
        await svc.importAgent(U, "someone@example.com", { provider: "anthropic", remote_agent_id: "agent_1" });
        assert.equal(rows[0].key_id, "ka");
        assert.equal(rows[0].imported, true);
    });

    // The fake repo grows what moving an agent needs.
    function movable(svc: any, rows: any[], sessions: string[] = ["sesn_old"]) {
        const removed: string[] = [];
        const repo = svc.deps.repo;
        repo.listFunctions = async () => [];
        repo.listCodeFunctions = async () => [];
        repo.remoteSessions = async () => [...sessions];
        repo.moveAccount = async (id: string, u: string, a: any, keyId: string | null, remoteId: string) => {
            const row = rows.find((r) => r.id === id && r.user_id === u && !r.imported);
            if (!row) return null;
            Object.assign(row, a, { key_id: keyId, remote_agent_id: remoteId });
            sessions.length = 0;
            return row;
        };
        const wrap = (b: any) => ({ ...b, removeAgent: async (id: string) => { removed.push(`agent:${id}`); }, removeSession: async (id: string) => { removed.push(`session:${id}`); } });
        svc.deps.backends.set("anthropic", wrap(svc.deps.backends.get("anthropic")));
        const own = svc.deps.ownBackend;
        svc.deps.ownBackend = (p: any, k: any) => wrap(own(p, k));
        return { removed, sessions };
    }

    it("moves an agent from the app's account to the user's key and back", async () => {
        const { svc, rows } = setup();
        const { removed, sessions } = movable(svc, rows);
        await svc.create(U, { provider: "anthropic", name: "A" });
        assert.equal(rows[0].key_id, null);
        const moved: any = await svc.update(U, "n1", { ...rows[0], key_id: "ka" });
        assert.equal(moved.key_id, "ka");
        assert.equal(rows[0].remote_agent_id, "agent_own_ka");
        // The old copy and its sessions went from the app's account; chats start fresh.
        assert.deepEqual(removed, ["session:sesn_old", "agent:agent_app"]);
        assert.deepEqual(sessions, []);
        await svc.update(U, "n1", { ...rows[0], key_id: "app" });
        assert.equal(rows[0].key_id, null);
        assert.equal(rows[0].remote_agent_id, "agent_app");
    });

    it("rescues an agent whose key was removed by moving it to the app's account", async () => {
        const { svc, rows, keys } = setup();
        const { removed } = movable(svc, rows);
        await svc.create(U, { provider: "anthropic", name: "A", key_id: "ka" });
        keys[0].enabled = false;
        await svc.update(U, "n1", { ...rows[0], key_id: "app" });
        assert.equal(rows[0].key_id, null);
        assert.deepEqual(removed, []); // the old key can't be reached, so nothing there is touched
    });

    it("keeps linked agents on the account they were linked from", async () => {
        const { svc, rows } = setup();
        movable(svc, rows);
        rows.push({ id: "n9", user_id: U, provider: "anthropic", name: "Linked", key_id: "ka", imported: true, remote_agent_id: "agent_console" });
        await assert.rejects(svc.update(U, "n9", { key_id: "app" }), /stays on the account it was linked from/);
    });
});

describe("provider auth errors", () => {
    it("names the key to fix and hides the echoed key", () => {
        const raw = "401 Incorrect API key provided: sk-proj-****abcd. You can find your API key at https://platform.openai.com/account/api-keys.";
        const app = providerError(raw, 401, { provider: "openai", key_id: null });
        assert.match(app, /OPENAI_API_KEY/);
        assert.doesNotMatch(app, /sk-proj/);
        assert.match(providerError(raw, undefined, { provider: "openai", key_id: "k1" }), /Settings → API keys/);
        assert.equal(providerError("Rate limited", 429, { provider: "openai", key_id: null }), "Rate limited");
    });
});
