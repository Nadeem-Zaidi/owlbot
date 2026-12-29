// Token counting, the basis of what users are charged: the usage wrapper's
// per-turn rows (summed, estimated flag, stored cost, retries) and the
// estimator used when a provider bills a call without reporting usage.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { UsageTrackingLLM, estimatedUsage, usageIncrement } from "../../src/llms/usage_tracking";
import { estimateTokens, IMAGE_TOKENS } from "../../src/llms/token_estimate";
import { estimateCostUsd } from "../../src/service/usage_pricing";
import type { UsageEntry } from "../../src/repository/usage_repository";

function fakeUsage(failFirst = 0) {
    const rows: UsageEntry[] = [];
    let fails = failFirst;
    return {
        rows,
        repo: {
            record: async (e: UsageEntry) => { if (fails-- > 0) throw new Error("db down"); rows.push(e); },
            lastMessageId: async () => 0,
            attachToLastReply: async () => undefined,
        } as any,
    };
}

function fakeLLM(chunks: any[]) {
    return {
        getProvider: () => "anthropic",
        getModel: () => "claude-opus-5-5",
        supportsTools: () => true,
        chat: async () => ({}) as any,
        summarizeChat: async () => "",
        async *chatStream() { for (const c of chunks) yield c; },
    } as any;
}

async function run(llm: UsageTrackingLLM) {
    const out: any[] = [];
    for await (const c of llm.chatStream([], "u1", "s1", "", new AbortController().signal)) out.push(c);
    // Rows are written in the generator's finally; let fire-and-forget side rows land.
    await new Promise((r) => setTimeout(r, 20));
    return out;
}

describe("usage tracking", () => {
    it("sums a turn's calls into one row with its cost, and records titles separately", async () => {
        const { rows, repo } = fakeUsage();
        const out = await run(new UsageTrackingLLM(fakeLLM([
            usageIncrement({ input_tokens: 1000, output_tokens: 200, cache_read_tokens: 5000 }, "claude-opus-5-5"),
            usageIncrement({ input_tokens: 300, output_tokens: 100 }, "claude-opus-5-5"),
            usageIncrement({ input_tokens: 50, output_tokens: 5 }, "claude-opus-5-5", "title"),
            { content: "", isDone: true },
        ]), repo));
        const chat = rows.find((r) => r.kind === "chat")!;
        assert.equal(chat.input_tokens, 1300);
        assert.equal(chat.output_tokens, 300);
        assert.equal(chat.cache_read_tokens, 5000);
        assert.equal(chat.requests, 2);
        assert.equal(chat.estimated, false);
        // 1300 × $4 + 300 × $20 + 5000 × $0.20 per million
        assert.ok(Math.abs(chat.costUsd! - (1300 * 4 + 300 * 20 + 5000 * 0.2) / 1e6) < 1e-12);
        const title = rows.find((r) => r.kind === "title")!;
        assert.equal(title.input_tokens, 50);
        assert.equal(out.find((c) => c.type === "usage").usage.requests, 2);
    });

    it("marks the turn estimated when any call was estimated", async () => {
        const { rows, repo } = fakeUsage();
        await run(new UsageTrackingLLM(fakeLLM([
            usageIncrement({ input_tokens: 100, output_tokens: 10 }, "claude-opus-5-5"),
            estimatedUsage({ messages: [{ role: "user", content: "hello there" }] }, "partial answer", "claude-opus-5-5"),
            { type: "cancelled" },
        ]), repo));
        assert.equal(rows[0].estimated, true);
        assert.equal(rows[0].requests, 2);
    });

    it("uses the provider's own cost when it reports one, and no cost for unpriced models", async () => {
        const a = fakeUsage();
        await run(new UsageTrackingLLM(fakeLLM([{ ...usageIncrement({ input_tokens: 10, output_tokens: 10 }, "some/model"), cost_usd: 0.0123 }]), a.repo));
        assert.equal(a.rows[0].costUsd, 0.0123);

        const b = fakeUsage();
        await run(new UsageTrackingLLM(fakeLLM([usageIncrement({ input_tokens: 10 }, "claude-opus-5-5"), usageIncrement({ input_tokens: 10 }, "unknown-model-x")]), b.repo));
        assert.equal(b.rows[0].costUsd, null, "a turn with an unpriced call has no reliable cost");
    });

    it("retries a failed usage write instead of losing it", async () => {
        const { rows, repo } = fakeUsage(2);
        await run(new UsageTrackingLLM(fakeLLM([usageIncrement({ input_tokens: 7 }, "claude-opus-5-5")]), repo));
        await new Promise((r) => setTimeout(r, 700));
        assert.equal(rows.length, 1);
        assert.equal(rows[0].input_tokens, 7);
    });

    it("stores whole, non-negative counts", () => {
        const inc = usageIncrement({ input_tokens: -5, output_tokens: 12.6, cache_read_tokens: null as any }) as any;
        assert.deepEqual(inc.usage, { input_tokens: 0, output_tokens: 13, cache_read_tokens: 0, cache_write_tokens: 0 });
    });
});

describe("token estimate", () => {
    it("counts an image as a fixed number of tokens, not its base64 size", () => {
        const photo = "A".repeat(1_400_000); // ~1 MB image as base64
        const anthropic = { messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: photo } }, { type: "text", text: "What is this?" }] }] };
        const openai = { input: [{ role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${photo}` }] }] };
        for (const body of [anthropic, openai]) {
            const n = estimateTokens(body);
            assert.ok(n >= IMAGE_TOKENS && n < IMAGE_TOKENS + 50, `got ${n}`);
        }
    });

    it("counts text at about 4 characters per token, without JSON framing", () => {
        const text = "word ".repeat(400); // 2000 chars
        const n = estimateTokens({ model: "x", stream: true, messages: [{ role: "user", content: text }] });
        assert.ok(n >= 500 && n <= 510, `got ${n}`);
    });

    it("counts tool schemas and tool-call inputs as JSON", () => {
        const tools = [{ name: "search", description: "Search the web", input_schema: { type: "object", properties: { q: { type: "string" } } } }];
        assert.ok(estimateTokens({ tools }) > estimateTokens({ tools: [{ name: "search", description: "Search the web" }] }));
    });
});

describe("pricing", () => {
    it("prices provider-prefixed and dated model ids as the base model", () => {
        const c = { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
        assert.equal(estimateCostUsd("anthropic/claude-opus-5-5", c), 4);
        assert.equal(estimateCostUsd("claude-sonnet-5-6-20261101", c), 2);
    });
});
