// SDK conversation history: transcripts, export formats, and the
// /api/sdk/conversations routes through the SDK (in-memory fakes, no DB).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { ApiHistory, csvRows, toMarkdown, toTranscript } from "../../src/service/api_history";
import type { ApiSessionFilter, ApiSessionRow } from "../../src/repository/sessiopn_repository";
import { createSdkRouter } from "../../src/routes/sdk_routes";
import { Gluon, GluonError } from "../../sdk/typescript/src/index";

const KEY = "sk-gluon-v1-test";
const U = "user-1";
const t = (min: number) => new Date(Date.UTC(2026, 11, 20, 10, min));

const stored: any[] = [
    { role: "user", type: "message", content: [{ type: "text", text: "Find laptops" }, { type: "input_base64_image", source: {} }], createdAt: t(0) },
    { role: "tool_call", type: "tool_call", tool_call_id: "c1", name: "create_excel_file", arguments: { rows: 5 }, createdAt: t(1) },
    { role: "tool_call_output", type: "tool_call_output", tool_call_id: "c1", output: JSON.stringify({ generated_file: { id: "f1", filename: "laptops.xlsx", kind: "excel", size: 10 } }), createdAt: t(1) },
    { role: "assistant", type: "message", content: [{ type: "output_text", text: "Here are 5, =cheap" }], metadata: { usage: { model: "gpt-app", total_tokens: 7 } }, createdAt: t(2) },
];

describe("history transcripts", () => {
    it("turns stored rows into a readable transcript", () => {
        const m = toTranscript(stored);
        assert.deepEqual(m.map((x) => [x.role, x.text]), [["user", "Find laptops\n[image]"], ["assistant", "Here are 5, =cheap"]]);
        assert.equal(m[1].model, "gpt-app");
        assert.deepEqual(m[1].files, [{ id: "f1", filename: "laptops.xlsx", kind: "excel", size: 10 }]);
        const withTools = toTranscript(stored, true);
        assert.deepEqual(withTools.map((x) => x.role), ["user", "tool", "assistant"]);
        assert.equal(withTools[1].tool?.name, "create_excel_file");
        assert.deepEqual((withTools[1].tool?.output as any).generated_file.id, "f1");
    });

    it("writes Markdown and safe CSV", () => {
        const c = { id: "conv-1", title: "Laptops", agent: { id: "ag", type: "agent" as const, name: "Researcher" }, api_key_id: "k", created_at: t(0).toISOString(), updated_at: t(2).toISOString(), messages: toTranscript(stored) };
        const md = toMarkdown(c);
        assert.match(md, /^# Laptops/);
        assert.match(md, /## Researcher/);
        assert.match(md, /📎 laptops\.xlsx/);
        const rows = csvRows(c);
        assert.equal(rows.length, 2);
        // Commas get quoted; a leading "=" can't run as a spreadsheet formula.
        assert.match(rows[1], /"Here are 5, =cheap"/);
        assert.ok(!csvRows({ ...c, title: "=HYPERLINK(1)" })[0].includes(",=HYPERLINK"));
    });
});

describe("Gluon SDK ↔ /api/sdk/conversations", () => {
    let server: ReturnType<express.Express["listen"]>;
    let gluon: Gluon;
    const sessions: (ApiSessionRow & { userid: string })[] = [];
    const messages = new Map<string, any[]>();
    const tagged: [string, string][] = [];

    // The repository's ordering and filters, in memory.
    const fakeSessions = {
        async apiSessionsPage(userId: string, o: ApiSessionFilter & { limit: number; after?: { ts: string; id: string } }) {
            const rows = sessions
                .filter((s) => s.userid === userId)
                .filter((s) => !o.agentId || s.agent_id === o.agentId || s.native_agent_id === o.agentId)
                .filter((s) => !o.keyId || s.api_key_id === o.keyId)
                .filter((s) => !o.since || s.updated_at >= new Date(o.since))
                .filter((s) => !o.until || s.updated_at <= new Date(o.until))
                .sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime() || b.id.localeCompare(a.id))
                .filter((s) => !o.after || s.updated_at.getTime() < Date.parse(o.after.ts) || (s.updated_at.getTime() === Date.parse(o.after.ts) && s.id < o.after.id));
            const page = rows.slice(0, o.limit);
            const last = page.at(-1);
            return { sessions: page, next: rows.length > o.limit && last ? { ts: last.updated_at.toISOString(), id: last.id } : null };
        },
        async apiSession(userId: string, id: string) { return sessions.find((s) => s.userid === userId && s.id === id) ?? null; },
    };

    before(async () => {
        for (let i = 1; i <= 5; i++) {
            sessions.push({ userid: U, id: `conv-${i}`, title: `Chat ${i}`, agent_id: i === 5 ? "ag-1" : null, native_agent_id: null, api_key_id: i % 2 ? "key-1" : "key-2", agent_name: i === 5 ? "Researcher" : null, created_at: t(i), updated_at: t(i) });
            messages.set(`conv-${i}`, stored);
        }
        sessions.push({ userid: "someone-else", id: "conv-x", title: "Not yours", agent_id: null, native_agent_id: null, api_key_id: null, agent_name: null, created_at: t(9), updated_at: t(9) });

        const history = new ApiHistory({
            sessions: fakeSessions,
            messages: {
                loadMessages: async (id) => messages.get(id) ?? [],
                deleteSession: async (id, userId) => { const i = sessions.findIndex((s) => s.id === id && s.userid === userId); if (i >= 0) sessions.splice(i, 1); },
            },
        });
        const app = express();
        app.use("/api/sdk", createSdkRouter({
            authenticate: async (tk) => (tk === KEY ? { id: "key-1", user_id: U, disabled: false } : null),
            messages: { createSession: async () => ({ id: "conv-new" }) },
            models: { listFor: async () => ({ providers: [{ id: "openai", label: "ChatGPT", byok: false, defaultModel: "gpt-app", models: [{ id: "gpt-app" }] }], defaultProvider: "openai", defaultProblem: null }) },
            agents: { list: async () => [] },
            sessionLink: async () => null,
            history,
            tagSession: async (sessionId, keyId) => { tagged.push([sessionId, keyId]); },
            runtime: { prepare: async (req: any) => ({ runId: "r", input: req.input, target: { kind: "chat", model: "gpt-app" } as any, stream: async function* () { yield { type: "message", role: "assistant", content: [{ type: "text", text: "ok" }] }; } } as any) },
        }));
        server = app.listen(0);
        await new Promise((r) => server.once("listening", r));
        gluon = new Gluon({ apiKey: KEY, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
    after(() => server.close());

    it("tags a new conversation with the key that started it", async () => {
        await gluon.call({ input: "Hi" });
        assert.deepEqual(tagged, [["conv-new", "key-1"]]);
    });

    it("lists newest first, page by page, with filters", async () => {
        const first = await gluon.conversations.list({ limit: 2 });
        assert.deepEqual(first.conversations.map((c) => c.id), ["conv-5", "conv-4"]);
        assert.ok(first.next_cursor);
        const second = await gluon.conversations.list({ limit: 2, cursor: first.next_cursor! });
        assert.deepEqual(second.conversations.map((c) => c.id), ["conv-3", "conv-2"]);

        const all: string[] = [];
        for await (const c of gluon.conversations.listAll()) all.push(c.id);
        assert.deepEqual(all, ["conv-5", "conv-4", "conv-3", "conv-2", "conv-1"]);

        assert.deepEqual((await gluon.conversations.list({ agent: "ag-1" })).conversations.map((c) => [c.id, c.agent?.name]), [["conv-5", "Researcher"]]);
        assert.deepEqual((await gluon.conversations.list({ keyId: "key-2" })).conversations.map((c) => c.id), ["conv-4", "conv-2"]);
        assert.deepEqual((await gluon.conversations.list({ since: t(4) })).conversations.map((c) => c.id), ["conv-5", "conv-4"]);
        await assert.rejects(gluon.conversations.list({ since: "yesterday-ish" }), (e: any) => e instanceof GluonError && e.status === 400);
        await assert.rejects(gluon.conversations.list({ cursor: "garbage" }), /cursor/);
    });

    it("reads one conversation, never someone else's", async () => {
        const c = await gluon.conversations.get("conv-5");
        assert.equal(c.title, "Chat 5");
        assert.deepEqual(c.messages.map((m) => m.role), ["user", "assistant"]);
        assert.deepEqual((await gluon.conversations.get("conv-5", { tools: true })).messages.map((m) => m.role), ["user", "tool", "assistant"]);
        await assert.rejects(gluon.conversations.get("conv-x"), (e: any) => e.status === 404);
    });

    it("exports one conversation or all of them", async () => {
        const md = await gluon.conversations.export({ id: "conv-5" });
        assert.match(md.filename, /\.md$/);
        assert.match(md.text, /^# Chat 5/);

        const jsonl = await gluon.conversations.export({ format: "jsonl" });
        assert.match(jsonl.filename, /^gluon-sdk-history-.*\.jsonl$/);
        const lines = jsonl.text.trim().split("\n").map((l) => JSON.parse(l));
        assert.deepEqual(lines.map((c) => c.id), ["conv-5", "conv-4", "conv-3", "conv-2", "conv-1"]);

        const json = JSON.parse((await gluon.conversations.export({ format: "json", keyId: "key-2" })).text);
        assert.deepEqual(json.conversations.map((c: any) => c.id), ["conv-4", "conv-2"]);

        const csv = (await gluon.conversations.export({ format: "csv" })).text.trim().split("\r\n");
        assert.equal(csv[0], "conversation_id,conversation_title,agent,created_at,role,model,text,files");
        assert.equal(csv.length, 1 + 5 * 2);

        await assert.rejects(gluon.conversations.export({ format: "pdf" as any }), /format must be/);
        await assert.rejects(gluon.conversations.export({ id: "conv-5", format: "csv" }), /md or json/);
    });

    it("deletes a conversation", async () => {
        await gluon.conversations.delete("conv-1");
        await assert.rejects(gluon.conversations.get("conv-1"), (e: any) => e.status === 404);
        await assert.rejects(gluon.conversations.delete("conv-x"), (e: any) => e.status === 404);
        assert.ok(sessions.some((s) => s.id === "conv-x"));
    });
});
