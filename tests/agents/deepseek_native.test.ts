// DeepSeek provider agents (run in this server's loop with a per-chat file
// workspace) and agents linked from a provider's console.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DeepSeekNativeBackend, FILE_LIMITS, cleanPath, fileTools } from "../../src/service/native_agents/deepseek_native";
import { mcpToolName } from "../../src/service/agents/agent_tools";
import { NativeAgentService } from "../../src/service/native_agents/native_agent_service";

// In-memory stand-in for native_session_files.
function memoryFiles() {
    const store = new Map<string, Map<string, string>>();
    const of = (s: string) => store.get(s) ?? store.set(s, new Map()).get(s)!;
    return {
        store,
        listFiles: async (s: string) => [...of(s)].sort().map(([path, c]) => ({ path, size: Buffer.byteLength(c), updated_at: new Date() })),
        readFile: async (s: string, p: string) => of(s).get(p) ?? null,
        writeFile: async (s: string, p: string, content: string, limits: { maxFiles: number; maxTotalBytes: number }) => {
            const m = of(s);
            const others = [...m].filter(([k]) => k !== p);
            if (others.length >= limits.maxFiles) return "too_many_files" as const;
            if (others.reduce((n, [, c]) => n + Buffer.byteLength(c), 0) + Buffer.byteLength(content) > limits.maxTotalBytes) return "too_large" as const;
            m.set(p, content);
            return "ok" as const;
        },
        deleteFile: async (s: string, p: string) => of(s).delete(p),
    };
}

// A streamed chat completion, as DeepSeek sends it.
const sse = (chunks: any[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { status: 200 });

const spec = (p: any = {}) => ({ name: "Notes", description: "", instructions: "Be brief.", model: "deepseek-flash", web_search: false, code_sandbox: true, knowledge_base: false, browser: false, mcp_servers: [], ...p });

async function turn(backend: DeepSeekNativeBackend, o: any = {}) {
    const events: any[] = [];
    for await (const ev of backend.runTurn({
        chatSessionId: "chat1", remoteAgentId: "local_x", remoteSessionId: null, title: "t", text: "save a note", tools: [],
        signal: new AbortController().signal, onSession: async () => {}, spec: spec(), ...o,
    })) events.push(ev);
    return events;
}

describe("DeepSeek agent loop", () => {
    it("calls a file tool, sends the result back, then answers", async () => {
        const files = memoryFiles();
        const bodies: any[] = [];
        const replies = [
            sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "write_file", arguments: '{"path":"notes/a.md",' } }] } }] },
                 { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"content":"hello"}' } }] } }] }]),
            sse([{ choices: [{ delta: { content: "Saved " } }] }, { choices: [{ delta: { content: "it." } }] },
                 { choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 40 } }]),
        ];
        const backend = new DeepSeekNativeBackend({ apiKey: "k", files, fetch: (async (_u: string, init: any) => { bodies.push(JSON.parse(init.body)); return replies.shift()!; }) as any });
        const events = await turn(backend, { history: [{ role: "user", text: "earlier question" }, { role: "assistant", text: "earlier answer" }] });

        assert.equal(files.store.get("chat1")?.get("notes/a.md"), "hello");
        assert.deepEqual(events.filter((e) => e.type === "text").map((e) => e.text).join(""), "Saved it.");
        assert.deepEqual(events.filter((e) => e.type.startsWith("tool")).map((e) => `${e.type}:${e.name}`), ["tool_start:write_file", "tool_end:write_file"]);
        assert.deepEqual(events.find((e) => e.type === "usage" && !e.estimated).usage, { input_tokens: 60, output_tokens: 5, cache_read_tokens: 40 });
        // The first request reported no usage: it's billed as an estimate, not for free.
        const estimate = events.find((e) => e.type === "usage" && e.estimated);
        assert.ok(estimate && estimate.usage.input_tokens > 0 && estimate.usage.output_tokens > 0);
        // First request: system prompt, history, the new message, and the file tools.
        assert.deepEqual(bodies[0].messages.map((m: any) => m.role), ["system", "user", "assistant", "user"]);
        assert.ok(bodies[0].tools.some((t: any) => t.function.name === "edit_file"));
        // Second request carries the tool call and its result.
        const tail = bodies[1].messages.slice(-2);
        assert.equal(tail[0].tool_calls[0].function.name, "write_file");
        assert.deepEqual([tail[1].role, tail[1].tool_call_id, tail[1].content], ["tool", "c1", "Wrote notes/a.md"]);
    });

    it("offers no file tools without the sandbox, and reports API errors", async () => {
        let body: any;
        const backend = new DeepSeekNativeBackend({ apiKey: "k", files: memoryFiles(), fetch: (async (_u: string, init: any) => { body = JSON.parse(init.body); return new Response("bad key", { status: 401 }); }) as any });
        const events = await turn(backend, { spec: spec({ code_sandbox: false }) });
        assert.equal(body.tools, undefined);
        assert.match(events.at(-1).message, /DeepSeek answered 401: bad key/);
    });

    it("stops a turn that keeps calling tools", async () => {
        const call = () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "list_files", arguments: "{}" } }] } }] }]);
        const backend = new DeepSeekNativeBackend({ apiKey: "k", files: memoryFiles(), fetch: (async () => call()) as any });
        const events = await turn(backend);
        assert.match(events.at(-1).message, /used tools 25 times/);
    });

    it("reads web pages through the guarded fetcher only", async () => {
        const read: string[] = [];
        const replies = [
            sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "w", function: { name: "read_web_page", arguments: '{"url":"https://example.com"}' } }] } }] }]),
            sse([{ choices: [{ delta: { content: "done" } }] }]),
        ];
        const backend = new DeepSeekNativeBackend({ apiKey: "k", files: memoryFiles(), readPage: async (u) => { read.push(u); return { url: u, text: "page" }; }, fetch: (async () => replies.shift()!) as any });
        await turn(backend, { spec: spec({ code_sandbox: false, web_search: true }) });
        assert.deepEqual(read, ["https://example.com"]);
    });
});

describe("file workspace", () => {
    it("accepts relative paths only", () => {
        assert.equal(cleanPath("./notes/a.md"), "notes/a.md");
        for (const bad of ["", "../x", "a/../b", "/etc/passwd", "a//b", "a/./b", "dir/", "a\\b", "x:y", "a".repeat(201)]) {
            assert.throws(() => cleanPath(bad), undefined, bad);
        }
    });

    it("edits exactly one match and enforces the size limits", async () => {
        const files = memoryFiles();
        const t = Object.fromEntries(fileTools(files as any, "s").map((x) => [x.name, x]));
        await t.write_file.run({ path: "a.txt", content: "one two two" });
        await assert.rejects(t.edit_file.run({ path: "a.txt", old_text: "two", new_text: "2" }), /appears 2 times/);
        await assert.rejects(t.edit_file.run({ path: "a.txt", old_text: "zzz", new_text: "2" }), /wasn't found/);
        await t.edit_file.run({ path: "a.txt", old_text: "one", new_text: "$&1" });
        assert.equal(await files.readFile("s", "a.txt"), "$&1 two two");
        assert.match(await t.read_file.run({ path: "a.txt" }), /^1\t\$&1 two two$/);
        assert.match(await t.search_files.run({ text: "TWO" }), /a\.txt:1:/);
        await assert.rejects(t.write_file.run({ path: "big.txt", content: "x".repeat(FILE_LIMITS.maxFileBytes + 1) }), /at most 512 KB/);
        await assert.rejects(t.read_file.run({ path: "missing.txt" }), /No file/);
    });

    it("keeps each chat's files apart", async () => {
        const files = memoryFiles();
        await fileTools(files as any, "s1")[2].run({ path: "a.txt", content: "mine" });
        assert.equal(await fileTools(files as any, "s2")[0].run({}), "The workspace is empty.");
    });

    it("gives MCP tools safe names", () => {
        assert.equal(mcpToolName("jira", "search issues!"), "jira__search_issues");
        assert.ok(mcpToolName("x".repeat(40), "y".repeat(40)).length <= 64);
    });
});

describe("linking agents from a provider's console", () => {
    function setup(remote: any = {}) {
        const rows: any[] = [];
        const removed: string[] = [];
        const repo = {
            activeProvider: async () => "anthropic",
            findByRemote: async (_p: string, id: string) => rows.find((r) => r.remote_agent_id === id) ?? null,
            create: async (u: string, a: any, remoteId: string, version: number | null, imported = false) => { const row = { ...a, id: `n${rows.length + 1}`, user_id: u, remote_agent_id: remoteId, remote_version: version, imported }; rows.push(row); return row; },
            get: async (id: string, u: string) => rows.find((r) => r.id === id && r.user_id === u) ?? null,
            update: async (id: string, _u: string, a: any, v: number | null) => Object.assign(rows.find((r) => r.id === id), a, { remote_version: v }),
            remoteSessions: async () => [],
            delete: async () => true,
            listFunctions: async () => [],
            listCodeFunctions: async () => [],
        };
        const backend = {
            provider: "anthropic", label: "Claude", hostsSessions: true,
            features: { web: "search", sandbox: "container", browser: false, import: true },
            models: () => ["claude-sonnet-5-5"],
            importAgent: async (id: string) => ({ remoteId: id, version: 3, name: "Console bot", description: "d", instructions: "sys", model: "claude-sonnet-5-5", web_search: true, code_sandbox: true, browser: false, mcp_servers: [], metadata: {}, archived: false, ...remote }),
            removeAgent: async (id: string) => { removed.push(id); },
            removeSession: async () => {},
            updateAgent: async () => { throw new Error("must not push to a linked agent"); },
        };
        const svc = new NativeAgentService({ repo: repo as any, backends: new Map([["anthropic", backend as any]]), messageService: {} as any, usage: {} as any, vectorDb: {} as any, embed: {} as any, agents: {} as any });
        return { svc, rows, removed };
    }
    process.env.OWNER_EMAILS = "owner@example.com";
    const OWNER = "owner@example.com";

    it("is for the app owner only", async () => {
        const { svc } = setup();
        await assert.rejects(svc.importAgent("u", "someone@example.com", { provider: "anthropic", remote_agent_id: "agent_123" }), /Only the app owner/);
    });

    it("links an agent with its console settings", async () => {
        const { svc, rows } = setup();
        const a: any = await svc.importAgent("u", OWNER, { provider: "anthropic", remote_agent_id: "agent_123" });
        assert.equal(a.name, "Console bot");
        assert.equal(a.imported, true);
        assert.equal(rows[0].instructions, "sys");
        assert.equal(rows[0].code_sandbox, true);
        await assert.rejects(svc.importAgent("u", OWNER, { provider: "anthropic", remote_agent_id: "agent_123" }), /already linked/);
    });

    it("refuses agents Owl Bot made for users, archived ones, and bad ids", async () => {
        await assert.rejects(setup({ metadata: { app: "owlbot" } }).svc.importAgent("u", OWNER, { provider: "anthropic", remote_agent_id: "agent_1" }), /created by Owl Bot/);
        await assert.rejects(setup({ archived: true }).svc.importAgent("u", OWNER, { provider: "anthropic", remote_agent_id: "agent_1" }), /archived/);
        await assert.rejects(setup().svc.importAgent("u", OWNER, { provider: "anthropic", remote_agent_id: "../agents" }), /doesn't look like an agent ID/);
    });

    it("never changes or deletes the agent in the console", async () => {
        const { svc, rows, removed } = setup();
        const a: any = await svc.importAgent("u", OWNER, { provider: "anthropic", remote_agent_id: "agent_9" });
        await svc.update("u", a.id, { name: "Renamed", icon: "⭐", instructions: "changed" });
        assert.deepEqual([rows[0].name, rows[0].icon, rows[0].instructions], ["Console bot", "⭐", "sys"]);
        await assert.rejects(svc.createFunction("u", a.id, { name: "f", url: "https://example.com", method: "GET" }), /managed in the provider's console/);
        await svc.delete("u", a.id);
        assert.deepEqual(removed, []);
    });
});

describe("chatting with a linked agent", () => {
    it("is allowed (only its tools are managed elsewhere)", async () => {
        const row = { id: "n1", user_id: "u", provider: "anthropic", imported: true, remote_agent_id: "agent_1", name: "Console bot" };
        const repo = {
            sessionLink: async () => ({ native_agent_id: "n1", remote_session_id: null, agent_id: null, has_messages: true }),
            get: async () => row,
            activeProvider: async () => "anthropic",
        };
        const svc = new NativeAgentService({ repo: repo as any, backends: new Map([["anthropic", { provider: "anthropic", label: "Claude" } as any]]), messageService: {} as any, usage: {} as any, vectorDb: {} as any, embed: {} as any, agents: {} as any });
        const link = await svc.agentForSession("chat", "u");
        assert.equal(link?.agent.id, "n1");
    });
});
