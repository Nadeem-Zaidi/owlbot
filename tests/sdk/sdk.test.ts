// The Gluon SDK against the real /api/sdk router, with a fake runtime:
// keys, model choice, conversations, agents, streaming and files.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { createSdkRouter, pickModel, toUserMessage } from "../../src/routes/sdk_routes";
import { Gluon, GluonError } from "../../sdk/typescript/src/index";

const KEY = "sk-gluon-v1-test";
const U = "user-1";

const providers = [
    { id: "openai", label: "ChatGPT", byok: false, defaultModel: "gpt-app", models: [{ id: "gpt-app" }, { id: "shared-model" }] },
    { id: "key:k1", label: "My Claude · your key", byok: true, defaultModel: "claude-own", models: [{ id: "claude-own" }, { id: "shared-model" }] },
];

describe("SDK helpers on the server", () => {
    it("turns text and images into the user message", () => {
        assert.deepEqual(toUserMessage("hi"), { type: "message", role: "user", content: [{ type: "text", text: "hi" }] });
        const m: any = toUserMessage([{ type: "text", text: "what is this" }, { type: "image", data: "AAAA", media_type: "image/jpeg" }, { type: "image_url", url: "https://x.test/a.png" }]);
        assert.deepEqual(m.content.map((p: any) => p.type), ["text", "input_base64_image", "input_url_image"]);
        assert.throws(() => toUserMessage(""), /input/);
        assert.throws(() => toUserMessage([{ type: "image_url", url: "http://insecure.test/a.png" }]), /https/);
        assert.throws(() => toUserMessage([{ type: "image", data: "x", media_type: "image/svg+xml" }]), /PNG, JPEG/);
    });

    it("finds the provider for a model, preferring the user's default", () => {
        assert.deepEqual(pickModel(providers, "openai"), {});
        assert.deepEqual(pickModel(providers, "openai", "claude-own"), { provider: "key:k1", model: "claude-own" });
        assert.deepEqual(pickModel(providers, "key:k1", "shared-model"), { provider: "key:k1", model: "shared-model" });
        assert.deepEqual(pickModel(providers, "openai", "shared-model"), { provider: "openai", model: "shared-model" });
        assert.deepEqual(pickModel(providers, "openai", undefined, "key:k1"), { provider: "key:k1", model: "claude-own" });
        assert.throws(() => pickModel(providers, "openai", "nope"), /isn't available to you/);
        assert.throws(() => pickModel(providers, "openai", "gpt-app", "key:k1"), /has no model/);
    });
});

describe("Gluon SDK ↔ /api/sdk", () => {
    let server: ReturnType<express.Express["listen"]>;
    let gluon: Gluon;
    const runs: any[] = [];
    const sessions = new Map<string, { agent_id: string | null; native_agent_id: string | null }>();
    let fail: string | null = null;
    let failCode: string | null = null;

    before(async () => {
        const app = express();
        app.use("/api/sdk", createSdkRouter({
            authenticate: async (t) => (t === KEY ? { id: "key-1", user_id: U, disabled: false } : t === "sk-gluon-v1-off" ? { id: "k2", user_id: U, disabled: true } : null),
            messages: { createSession: async () => { const id = `conv-${sessions.size + 1}`; sessions.set(id, { agent_id: null, native_agent_id: null }); return { id }; } },
            models: { listFor: async () => ({ providers, defaultProvider: "openai", defaultProblem: null }) },
            agents: { list: async () => [{ id: "ag-1", name: "Researcher", icon: "🔎", description: "", provider: null, model: null }] },
            nativeAgents: { overview: async () => ({ agents: [
                { id: "na-1", name: "Claude helper", icon: "🤖", description: "", provider: "anthropic", model: "claude", active: true },
                { id: "na-off", name: "Old GPT", icon: "🤖", description: "", provider: "openai", model: "gpt", active: false },
            ] }) },
            sessionLink: async (id, userId) => (userId === U ? sessions.get(id) ?? null : null),
            files: { load: async (_u, id) => ({ filename: "Q3 report.xlsx", mime: "application/vnd.ms-excel", buffer: Buffer.from(`file ${id}`) }) },
            runtime: {
                prepare: async (req: any) => {
                    runs.push(req);
                    // First message of a chat started from an agent attaches it (as the real runtime does).
                    const s = sessions.get(req.sessionId)!;
                    if (req.agentId && !s.agent_id) s.agent_id = req.agentId;
                    if (req.nativeAgentId && !s.native_agent_id) s.native_agent_id = req.nativeAgentId;
                    return {
                        runId: "r", input: req.input, target: { kind: "chat", model: req.model ?? "gpt-app" } as any,
                        stream: async function* () {
                            yield { type: "message", role: "assistant", content: [{ type: "text", text: "Hello " }] };
                            if (req.agentId) {
                                yield { type: "function_call", name: "create_excel_file", tool_call_id: "t1" };
                                yield { type: "function_call_output", tool_call_id: "t1", output: JSON.stringify({ generated_file: { id: "f1", filename: "laptops.xlsx", kind: "excel", size: 9 } }) };
                            }
                            if (fail) { yield { type: "error", message: fail, ...(failCode ? { code: failCode } : {}) }; return; }
                            yield { type: "message", role: "assistant", content: [{ type: "text", text: "world" }] };
                            yield { type: "usage", usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5, model: req.model ?? "gpt-app" } };
                            yield { type: "message", role: "assistant", isDone: true };
                        },
                    } as any;
                },
            },
        }));
        server = app.listen(0);
        await new Promise((r) => server.once("listening", r));
        gluon = new Gluon({ apiKey: KEY, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
    after(() => server.close());

    it("calls the default model and returns the whole reply", async () => {
        const r = await gluon.call({ input: "Hi" });
        assert.equal(r.text, "Hello world");
        assert.equal(r.model, "gpt-app");
        assert.equal(r.usage?.total_tokens, 5);
        assert.match(r.conversationId, /^conv-/);
        assert.equal(runs.at(-1).channel, "api");
        assert.equal(runs.at(-1).provider, null);
    });

    it("runs a named model on the source that has it, with instructions", async () => {
        const r = await gluon.call({ model: "claude-own", input: "Hi", instructions: "Be brief." });
        assert.equal(r.model, "claude-own");
        assert.equal(runs.at(-1).provider, "key:k1");
        assert.equal(runs.at(-1).instructions, "Be brief.");
        await assert.rejects(gluon.call({ model: "missing", input: "x" }), (e: any) => e instanceof GluonError && e.status === 404 && e.code === "model_not_found");
    });

    it("keeps a conversation going", async () => {
        const chat = gluon.conversation({ model: "gpt-app" });
        await chat.send("one");
        const first = chat.id;
        await chat.send("two");
        assert.equal(chat.id, first);
        assert.equal(runs.at(-1).sessionId, first);
        await assert.rejects(gluon.call({ input: "x", conversationId: "someone-elses" }), /Conversation not found/);
    });

    it("streams text, then the result", async () => {
        const seen: string[] = [];
        let done: any = null;
        for await (const e of gluon.stream({ input: "Hi" })) {
            if (e.type === "text") seen.push(e.delta);
            if (e.type === "done") done = e.result;
        }
        assert.deepEqual(seen, ["Hello ", "world"]);
        assert.equal(done.text, "Hello world");
    });

    it("lists and runs agents, with their files", async () => {
        const list = await gluon.agents.list();
        assert.deepEqual(list.map((a) => [a.id, a.type, a.available]), [["ag-1", "agent", true], ["na-1", "provider_agent", true], ["na-off", "provider_agent", false]]);
        const r = await gluon.agents.run({ agent: "ag-1", input: "Find laptops" });
        assert.equal(runs.at(-1).agentId, "ag-1");
        assert.deepEqual(r.files, [{ id: "f1", filename: "laptops.xlsx", kind: "excel", size: 9 }]);
        const file = await gluon.files.download("f1");
        assert.equal(file.filename, "Q3 report.xlsx");
        assert.equal(new TextDecoder().decode(file.data), "file f1");

        await gluon.agents.run({ agent: "na-1", input: "Hi" });
        assert.equal(runs.at(-1).nativeAgentId, "na-1");
        await assert.rejects(gluon.agents.run({ agent: "na-off", input: "Hi" }), /turned off/);
        await assert.rejects(gluon.agents.run({ agent: "nobody", input: "Hi" }), /Agent not found/);
        // A conversation stays with its agent.
        await assert.rejects(gluon.agents.run({ agent: "na-1", input: "Hi", conversationId: r.conversationId }), /another agent/);
        await assert.rejects(gluon.call({ input: "Hi", conversationId: r.conversationId }), /continue it with gluon.call|another agent|isn't an agent/);
    });

    it("streams an agent's tool steps and files", async () => {
        const types: string[] = [];
        for await (const e of gluon.agents.stream({ agent: "ag-1", input: "Go" })) types.push(e.type === "tool" ? `tool:${e.status}` : e.type);
        assert.deepEqual(types, ["start", "text", "tool:started", "file", "tool:done", "text", "done"]);
    });

    it("reports run errors, bad keys and missing keys clearly", async () => {
        fail = "You've used this month's tokens on your plan.";
        try {
            await assert.rejects(gluon.call({ input: "Hi" }), (e: any) => e instanceof GluonError && /this month's tokens/.test(e.message));
            await assert.rejects((async () => { for await (const _ of gluon.stream({ input: "Hi" })) { /* */ } })(), /this month's tokens/);
        } finally {
            fail = null;
        }
        await assert.rejects(gluon.call({ input: "Hi", apiKey: "sk-gluon-v1-wrong" }), (e: any) => e.status === 401 && e.code === "invalid_api_key");
        await assert.rejects(gluon.call({ input: "Hi", apiKey: "sk-gluon-v1-off" }), (e: any) => e.status === 403);
        await assert.rejects(new Gluon({ baseUrl: "http://127.0.0.1:1" }).call({ input: "Hi", apiKey: "" }), /Pass apiKey|network|reach/);
        await assert.rejects(gluon.call({ input: "  " }), /Pass `input`/);
    });

    it("keeps an out-of-credit stop apart from other failures", async () => {
        fail = "You're out of credit.";
        failCode = "quota_exceeded";
        try {
            await assert.rejects(gluon.call({ input: "Hi" }), (e: any) => e.status === 402 && e.code === "quota_exceeded");
            await assert.rejects((async () => { for await (const _ of gluon.stream({ input: "Hi" })) { /* */ } })(), (e: any) => e.code === "quota_exceeded");
        } finally {
            fail = null;
            failCode = null;
        }
    });
});
