// Chat auto-compaction: free trimming of older turns, model-aware budgets,
// the summary step, in-loop pruning of tool results and overflow detection.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { microcompact } from "../../src/core/context/microcompact";
import { textTokens, sumTokens } from "../../src/core/context/tokens";
import { contextWindow, historyBudget, loopBudget } from "../../src/core/context/budget";
import { SummaryContextEngine, type StoredSummary } from "../../src/core/context/context_engine";
import { chatResultSlots, isContextOverflow, pruneToolResults } from "../../src/llms/loop_context";

const user = (text: string, extra: any[] = []) => ({ type: "message", role: "user", content: [{ type: "input_text", text }, ...extra] }) as any;
const assistant = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] }) as any;
const call = (id: string, args: string) => ({ role: "tool_call", type: "tool_call", tool_call_id: id, name: "search", arguments: args }) as any;
const output = (id: string, out: string) => ({ role: "tool_call_output", type: "tool_call_output", tool_call_id: id, output: out }) as any;
const image = { type: "input_base64_image", data: "A".repeat(500_000), mimeType: "image/png" };

function memoryStore() {
    const saved = new Map<string, StoredSummary>();
    return {
        saved,
        store: {
            get: async (id: string) => saved.get(id) ?? null,
            save: async (id: string, summary: string, uptoIndex: number) => { saved.set(id, { summary, uptoIndex }); },
        },
    };
}

describe("free trimming of older turns", () => {
    const history = [
        user("find laptops", [image]),
        call("c1", JSON.stringify({ q: "laptops", body: "x".repeat(10_000) })),
        output("c1", "result ".repeat(2_000)),
        assistant("Here are some laptops."),
        user("and phones?"),
        call("c2", '{"q":"phones"}'),
        output("c2", "phone ".repeat(2_000)),
        assistant("Here are phones."),
        user("thanks, which is cheapest?"),
    ];

    it("shortens old tool results, inputs and images, and keeps the newest turns whole", () => {
        const { messages, savedTokens } = microcompact(history);
        assert.ok(savedTokens > 3_000, `saved ${savedTokens}`);
        assert.match(messages[2].output, /more characters of this tool result left out/);
        assert.ok(messages[2].output.length < 1_000);
        assert.doesNotThrow(() => JSON.parse(messages[1].arguments), "tool inputs stay valid JSON");
        assert.equal(messages[0].content[1].type, "text", "the old image isn't re-sent");
        // The last two user turns are untouched (same objects).
        for (let i = 4; i < history.length; i++) assert.equal(messages[i], history[i]);
        // Pairing is kept.
        assert.deepEqual(messages.map((m: any) => m.tool_call_id ?? null), history.map((m: any) => m.tool_call_id ?? null));
    });

    it("leaves a short chat alone", () => {
        const short = [user("hi"), assistant("hello"), user("how are you?")];
        assert.equal(microcompact(short).messages, short);
    });
});

describe("token estimates and budgets", () => {
    it("counts non-Latin scripts at more tokens per character", () => {
        const hindi = "नमस्ते, आप कैसे हैं? मैं ठीक हूँ।".repeat(20);
        const english = "Hello, how are you? I am fine.".repeat(20);
        assert.ok(textTokens(hindi) / hindi.length > 2 * (textTokens(english) / english.length));
    });

    it("caps the history budget by the model's context window", () => {
        assert.equal(contextWindow("anthropic/claude-opus-5-5"), 1_000_000);
        assert.equal(historyBudget("claude-opus-5-5", 24_000), 24_000);
        assert.equal(historyBudget("some-8k-model", 24_000), 16_000, "unknown models get a cautious 32k window");
        assert.ok(loopBudget("claude-opus-5-5", 24_000) >= 100_000);
        assert.ok(loopBudget("unknown", 24_000) <= 24_000);
    });
});

describe("summary engine", () => {
    const longTurn = (n: number) => [user(`question ${n} ${"detail ".repeat(800)}`), assistant(`answer ${n} ${"more ".repeat(800)}`)];

    it("trims instead of summarizing when that is enough", async () => {
        const { store } = memoryStore();
        let calls = 0;
        const engine = new SummaryContextEngine(store, { historyTokens: 8_000 });
        const history = [user("look this up"), call("c1", "{}"), output("c1", "data ".repeat(20_000)), assistant("done"), user("ok"), assistant("sure"), user("next")];
        const res = await engine.assemble(history, { sessionId: "s1", model: "claude-opus-5-5", summarize: async () => { calls++; return { text: "x" }; } });
        assert.equal(calls, 0);
        assert.equal(res.compacted, false);
        assert.ok((res.trimmedTokens ?? 0) > 20_000);
        assert.ok(sumTokens(res.messages) < 8_000);
    });

    it("summarizes older turns with the structured prompt and attaches the summary", async () => {
        const { store, saved } = memoryStore();
        let prompt = "";
        const engine = new SummaryContextEngine(store, { historyTokens: 6_000 });
        const history = [...longTurn(1), ...longTurn(2), ...longTurn(3), ...longTurn(4), user("what now?")];
        const res = await engine.assemble(history, {
            sessionId: "s2", model: "claude-opus-5-5",
            summarize: async (system) => { prompt = system; return { text: "## Goal\n- The user compares answers.", usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 } }; },
        });
        assert.equal(res.compacted, true);
        assert.match(prompt, /## Goal[\s\S]*## User's messages[\s\S]*## Key details[\s\S]*## Current work[\s\S]*## Next step/);
        assert.ok(saved.get("s2")!.uptoIndex > 0);
        const firstUser = res.messages.find((m: any) => m.role === "user") as any;
        assert.match(firstUser.content[0].text, /<conversation_summary>[\s\S]*The user compares answers/);
        assert.equal(res.usage.length, 1);
    });

    it("never fails the turn when the summary fails", async () => {
        const { store } = memoryStore();
        const engine = new SummaryContextEngine(store, { historyTokens: 6_000 });
        const history = [...longTurn(1), ...longTurn(2), ...longTurn(3), user("go on")];
        const res = await engine.assemble(history, { sessionId: "s3", model: "claude-opus-5-5", summarize: async () => { throw new Error("down"); } });
        assert.equal(res.compacted, false);
        assert.equal((res.messages.at(-1) as any).content[0].text, "go on");
    });
});

describe("tool loop pruning", () => {
    const loop = () => [
        { role: "user", content: "research this" },
        ...[1, 2, 3, 4, 5].flatMap((n) => [
            { role: "assistant", content: null, tool_calls: [{ id: `c${n}`, type: "function", function: { name: "fetch", arguments: "{}" } }] },
            { role: "tool", tool_call_id: `c${n}`, content: `page ${n} `.repeat(5_000) },
        ]),
    ];

    it("shortens older results first and keeps the newest whole", () => {
        const items = loop();
        const n = pruneToolResults(items, chatResultSlots, { limit: 40_000 });
        assert.ok(n >= 2);
        const tools = items.filter((m: any) => m.role === "tool") as any[];
        assert.match(tools[0].content, /tool result shortened/);
        assert.ok(!tools[4].content.includes("shortened"), "the newest result stays whole");
        assert.deepEqual(tools.map((t) => t.tool_call_id), ["c1", "c2", "c3", "c4", "c5"]);
    });

    it("does nothing under the limit, and prunes harder when forced", () => {
        const items = loop();
        assert.equal(pruneToolResults(items, chatResultSlots, { limit: 10_000_000 }), 0);
        assert.ok(pruneToolResults(items, chatResultSlots, { limit: 0, force: true }) >= 5);
        assert.ok((items.at(-1) as any).content.length < 1_000);
    });
});

describe("context overflow errors", () => {
    it("recognizes each provider's wording, but not rate limits", () => {
        assert.ok(isContextOverflow(new Error("prompt is too long: 1050000 tokens > 1000000 maximum")));
        assert.ok(isContextOverflow({ error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." } }));
        assert.ok(isContextOverflow(new Error("This model's maximum context length is 131072 tokens.")));
        assert.ok(!isContextOverflow(new Error("Rate limit reached: tokens per minute (TPM) limit")));
        assert.ok(!isContextOverflow(new Error("Invalid API key")));
    });
});

describe("compaction outside a turn (Claude-style)", () => {
    const { ChatCompactor } = require("../../src/core/context/compactor");
    const { setContextEngine, WindowContextEngine } = require("../../src/core/context/context_engine");
    const { UsageTrackingLLM } = require("../../src/llms/usage_tracking");
    const longTurn = (n: number) => [user(`question ${n} ${"detail ".repeat(800)}`), assistant(`answer ${n} ${"more ".repeat(800)}`)];

    function setup(history: any[], summary = "## Goal\n- Compare answers.") {
        const mem = memoryStore();
        const engine = new SummaryContextEngine(mem.store, { historyTokens: 6_000 });
        setContextEngine(engine);
        const events: any[] = [];
        const prompts: string[] = [];
        const llm = { summarize: async (_s: string, text: string) => { prompts.push(text); return { text: summary, model: "m" }; } } as any;
        const compactor = new ChatCompactor({ messages: { loadMessages: async () => history }, events: { publish: (_u: string, e: any) => events.push(e) } });
        return { mem, engine, events, prompts, llm, compactor };
    }

    it("Compact now summarizes all but the latest turn, with the user's focus", async () => {
        const history = [user("hi"), assistant("hello"), user("pricing is ₹499"), assistant("noted"), user("latest question")];
        const { mem, events, prompts, llm, compactor } = setup(history);
        const out = await compactor.compactNow("u1", "s1", llm, "claude-opus-5-5", "the pricing");
        assert.equal(out.compacted, true);
        assert.equal(mem.saved.get("s1")!.uptoIndex, 4, "the latest user turn stays verbatim");
        assert.match(prompts[0], /focus on: "the pricing"/);
        assert.deepEqual(events, [{ type: "context.compacted", sessionId: "s1", auto: false, messages: 4 }]);
        assert.deepEqual(await compactor.state("s1"), { summarized: true, uptoIndex: 4 });
    });

    it("compacts in the background after a reply only when the chat is near its budget", async () => {
        const small = setup([user("hi"), assistant("hello")]);
        small.compactor.afterTurn("u1", "s1", small.llm, "claude-opus-5-5");
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(small.prompts.length, 0);

        const big = setup([...longTurn(1), ...longTurn(2), ...longTurn(3), ...longTurn(4)]);
        big.compactor.afterTurn("u1", "s2", big.llm, "claude-opus-5-5");
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(big.prompts.length, 1);
        assert.equal(big.events[0].auto, true);
        // The next turn reuses that summary instead of summarizing again.
        let turnSummaries = 0;
        const res = await big.engine.assemble([...longTurn(1), ...longTurn(2), ...longTurn(3), ...longTurn(4), user("next")], {
            sessionId: "s2", model: "claude-opus-5-5", summarize: async () => { turnSummaries++; return { text: "x" }; },
        });
        assert.equal(turnSummaries, 0);
        assert.equal(res.compacted, false);
    });

    it("says why when there is nothing to compact or compaction is off", async () => {
        const { compactor, llm } = setup([user("only message")]);
        assert.equal((await compactor.compactNow("u1", "s1", llm, "claude-opus-5-5")).compacted, false);
        setContextEngine(new WindowContextEngine());
        await assert.rejects(compactor.compactNow("u1", "s1", llm, "claude-opus-5-5"), /turned off/);
    });

    it("records the summary's tokens as compaction usage, and respects the plan limit", async () => {
        const rows: any[] = [];
        const inner = { getProvider: () => "anthropic", getModel: () => "claude-opus-5-5", summarize: async () => ({ text: "s", usage: { input_tokens: 900, output_tokens: 100, cache_read_tokens: 0, cache_write_tokens: 0 }, model: "claude-opus-5-5" }) } as any;
        const tracked = new UsageTrackingLLM(inner, { record: async (e: any) => { rows.push(e); } } as any);
        await tracked.summarize("sys", "text", { userId: "u1", sessionId: "s1" });
        assert.equal(rows[0].kind, "compaction");
        assert.equal(rows[0].input_tokens, 900);
        assert.ok(rows[0].costUsd > 0);

        const gate = UsageTrackingLLM.quotaGate;
        UsageTrackingLLM.quotaGate = async () => "over the limit";
        try {
            await assert.rejects(tracked.summarize("sys", "text", { userId: "u1", sessionId: "s1" }), /over the limit/);
        } finally {
            UsageTrackingLLM.quotaGate = gate;
        }
    });
});
