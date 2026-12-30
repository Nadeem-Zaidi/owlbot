// Charging accuracy: long-prompt prices, unpriced models at the cheapest
// known price, one cost function shared by balance and reports, and a long
// reply stopping between model calls once the credit is used up.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chargedCostUsd, costOrFallbackUsd, estimateCostUsd, SEED_PRICES } from "../../src/service/usage_pricing";
import { UsageTrackingLLM, usageIncrement } from "../../src/llms/usage_tracking";
import { BillingService } from "../../src/service/billing/billing_service";

const none = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

describe("charging accuracy", () => {
    it("prices the new models", () => {
        close(estimateCostUsd("deepseek-flash", { ...none, input_tokens: 1_000_000, output_tokens: 1_000_000 })!, 1.5);
        close(estimateCostUsd("deepseek-v4-pro", { ...none, cache_read_tokens: 1_000_000 })!, 0.044);
        close(estimateCostUsd("gpt-6-astra", { ...none, output_tokens: 1_000_000 })!, 50);
    });

    it("charges the long-prompt rate for the whole request above the threshold", () => {
        const short = estimateCostUsd("claude-haiku-5-5", { ...none, input_tokens: 100_000, output_tokens: 1_000 })!;
        close(short, (100_000 * 0.1 + 1_000 * 0.5) / 1e6);
        // 60K fresh + 50K cached = 110K input → $0.50 / $2.50 (cache scaled the same)
        const long = estimateCostUsd("claude-haiku-5-5", { ...none, input_tokens: 60_000, cache_read_tokens: 50_000, output_tokens: 1_000 })!;
        close(long, (60_000 * 0.5 + 50_000 * 0.05 + 1_000 * 2.5) / 1e6);
        close(estimateCostUsd("gpt-6-astra", { ...none, input_tokens: 300_000 })!, 300_000 * 20 / 1e6);
    });

    it("charges an unpriced model at the cheapest known price, never more", () => {
        const cheapest = Object.values(SEED_PRICES).reduce((a, b) => (b.output < a.output ? b : a));
        const c = { ...none, input_tokens: 1_000_000, output_tokens: 1_000_000 };
        assert.equal(estimateCostUsd("brand-new-model", c), null);
        close(costOrFallbackUsd("brand-new-model", c), cheapest.input + cheapest.output);
        assert.ok(cheapest.output <= 0.6);
    });

    it("adds stored cost and reprices only the rows without one", () => {
        close(chargedCostUsd("claude-opus-5-5", 0.25, none), 0.25);
        close(chargedCostUsd("claude-opus-5-5", 0.25, { ...none, input_tokens: 1_000_000 }), 4.25);
    });
});

describe("stopping a long reply when the credit runs out", () => {
    const gate = UsageTrackingLLM.quotaGate;
    afterEach(() => { UsageTrackingLLM.quotaGate = gate; });

    // A provider making three model calls ($1 each on Sonnet 5.6: 100K output tokens).
    const inner: any = {
        calls: 0,
        getProvider: () => "anthropic", getModel: () => "claude-sonnet-5-6", supportsTools: () => true,
        async *chatStream() {
            for (let i = 0; i < 3; i++) {
                inner.calls++;
                yield { type: "text", content: `step ${i} ` };
                yield usageIncrement({ output_tokens: 100_000 }, "claude-sonnet-5-6");
            }
            yield { type: "text", content: "done", isDone: true };
        },
    };
    const rows: any[] = [];
    const usage: any = { record: async (e: any) => { rows.push(e); }, lastMessageId: async () => 0, attachToLastReply: async () => {} };

    it("stops between calls once the turn's cost passes the balance, and still records what ran", async () => {
        inner.calls = 0; rows.length = 0;
        const balance = 1.5;
        UsageTrackingLLM.quotaGate = async (_u, pending = 0) => (balance - pending > 0 ? null : "You're out of credit.");
        const llm = new UsageTrackingLLM(inner, usage);
        const out: any[] = [];
        for await (const c of llm.chatStream([], "u1", "s1", "", new AbortController().signal)) out.push(c);
        assert.equal(inner.calls, 2);
        const err = out.find((c) => c.type === "error");
        assert.equal(err?.code, "quota_exceeded");
        assert.match(err.message, /Stopped partway/);
        assert.ok(out.some((c) => c.type === "usage"));
        assert.equal(rows.length, 1);
        close(rows[0].costUsd, 2);
    });

    it("runs to the end when there's enough credit", async () => {
        inner.calls = 0; rows.length = 0;
        UsageTrackingLLM.quotaGate = async (_u, pending = 0) => (10 - pending > 0 ? null : "out");
        const out: any[] = [];
        for await (const c of new UsageTrackingLLM(inner, usage).chatStream([], "u1", "s1", "", new AbortController().signal)) out.push(c);
        assert.equal(inner.calls, 3);
        assert.ok(!out.some((c) => c.type === "error"));
    });

    it("counts the reply in progress against the balance (markup included)", async () => {
        const repo: any = {
            touchAccount: async () => {}, emailOf: async () => null,
            openWallet: async () => ({ startedAt: new Date(0), created: false }),
            ledgerTotals: async () => ({ credit_usd: 5, paid: true }),
            addLedger: async () => false, usageSince: async () => [],
            currentPlan: async () => ({ id: "sub_1", status: "active" }),
        };
        const svc = new BillingService(repo, { keyId: "", keySecret: "", webhookSecret: "", enforce: true, exemptEmails: [] }, { orders: { create: async () => ({}) }, subscriptions: {} as any },
            () => ({ planUsd: 2, razorpayPlanId: null, packsUsd: [5], currency: "USD", usdInr: 86, markupPct: 25, welcomeUsd: 0, lowBalanceUsd: 1 }));
        assert.equal(await svc.checkAllowed("u1", 3.9), null);          // $4.875 of $5
        assert.match(String(await svc.checkAllowed("u1", 4)), /out of credit/); // $5.00
    });
});
