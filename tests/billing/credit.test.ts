// Prepaid credit: balance = credit added − platform fees − usage cost; the
// monthly fee is charged once; a payment confirmed twice credits once;
// refunds, the gate and the welcome credit. In-memory fakes, no DB.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { BillingService } from "../../src/service/billing/billing_service";
import { BillingConfig, chargeFor, feePeriod } from "../../src/service/billing/billing_config";

const none = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };

function fakeRepo() {
    const ledger: any[] = [];
    const orders = new Map<string, any>();
    const wallets = new Map<string, Date>();
    const events = new Set<string>();
    let usage: any[] = [];
    const keyOf = (e: any) =>
        e.payment_id ? `p:${e.payment_id}:${e.kind}` : e.kind === "platform_fee" ? `f:${e.user_id}:${e.period}` : e.kind === "welcome" ? `w:${e.user_id}` : null;
    const repo = {
        touchAccount: async () => {},
        emailOf: async (u: string) => (u === "owner" ? "owner@example.com" : null),
        openWallet: async (u: string) => {
            const had = wallets.has(u);
            if (!had) wallets.set(u, new Date(Date.now() - 1000));
            return { startedAt: wallets.get(u)!, created: !had };
        },
        ledgerTotals: async (u: string) => {
            const rows = ledger.filter((r) => r.user_id === u);
            return { credit_usd: rows.reduce((s, r) => s + r.amount_usd, 0), paid: rows.some((r) => r.kind === "topup") };
        },
        addLedger: async (e: any) => {
            const k = keyOf(e);
            if (k && ledger.some((r) => keyOf(r) === k)) return false;
            ledger.push({ id: ledger.length + 1, period: null, payment_id: null, note: null, ...e, created_at: new Date() });
            return true;
        },
        ledger: async (u: string) => ledger.filter((r) => r.user_id === u).slice().reverse(),
        insertOrder: async (o: any) => { orders.set(o.id, { ...o, status: "created", payment_id: null }); },
        getOrder: async (id: string) => orders.get(id) ?? null,
        orderByPayment: async (pid: string) => [...orders.values()].find((o) => o.payment_id === pid) ?? null,
        markOrder: async (id: string, status: string, pid: string | null) => { const o = orders.get(id); if (o) { o.status = status; o.payment_id = pid ?? o.payment_id; } },
        recordPayment: async () => {},
        claimEvent: async (id: string) => (events.has(id) ? false : (events.add(id), true)),
        releaseEvent: async (id: string) => { events.delete(id); },
        usageSince: async () => usage,
    };
    return { repo, ledger, orders, setUsage: (u: any[]) => { usage = u; } };
}

const PRICES: BillingConfig = { platformFeeUsd: 2, packsUsd: [5, 10, 20], currency: "INR", usdInr: 86, markupPct: 0, welcomeUsd: 0, lowBalanceUsd: 1 };

function setup(over: Partial<BillingConfig> = {}, enforce = true) {
    const f = fakeRepo();
    let n = 0;
    const razorpay = { orders: { create: async (b: any) => ({ id: `order_${++n}`, ...b }) } };
    const svc = new BillingService(f.repo as any,
        { keyId: "rzp_test", keySecret: "secret", webhookSecret: "whsec", enforce, exemptEmails: ["owner@example.com"] },
        razorpay, () => ({ ...PRICES, ...over }));
    const pay = async (user: string, usd: number, paymentId = `pay_${usd}_${Math.random()}`) => {
        const o = await svc.startTopup(user, null, usd);
        const sig = createHmac("sha256", "secret").update(`${o.orderId}|${paymentId}`).digest("hex");
        await svc.verifyTopup(user, { razorpay_order_id: o.orderId, razorpay_payment_id: paymentId, razorpay_signature: sig });
        return { order: o, paymentId };
    };
    const webhook = (body: any, id: string) => {
        const raw = Buffer.from(JSON.stringify(body));
        return svc.handleWebhook(raw, createHmac("sha256", "whsec").update(raw).digest("hex"), id);
    };
    return { svc, f, pay, webhook };
}

describe("prepaid credit", () => {
    it("blocks a new account until it adds credit, with a clear message", async () => {
        const { svc } = setup();
        assert.match(String(await svc.checkAllowed("u1")), /Add credit to start/);
    });

    it("takes the platform fee from the first top-up, once a month", async () => {
        const { svc, f, pay } = setup();
        await pay("u1", 5);
        let w = await svc.wallet("u1", true);
        assert.equal(w.balanceUsd, 3);
        await pay("u1", 10);
        w = await svc.wallet("u1", true);
        assert.equal(w.balanceUsd, 13);
        assert.equal(f.ledger.filter((r) => r.kind === "platform_fee").length, 1);
        assert.equal(f.ledger.find((r) => r.kind === "platform_fee").period, feePeriod());
        assert.equal(await svc.checkAllowed("u1"), null);
    });

    it("takes usage off the balance and blocks at zero", async () => {
        const { svc, f, pay } = setup();
        await pay("u1", 5);
        f.setUsage([{ model: "claude-opus-5-5", cost_usd: 1.25, ...none }]);
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 1.75);
        f.setUsage([{ model: "claude-opus-5-5", cost_usd: 3.5, ...none }]);
        const w = await svc.wallet("u1", true);
        assert.equal(w.balanceUsd, -0.5);
        assert.equal(w.allowed, false);
        assert.match(String(await svc.checkAllowed("u1")), /out of credit/);
    });

    it("prices older rows without a stored cost, and applies the markup", async () => {
        const { svc, f, pay } = setup({ markupPct: 10, platformFeeUsd: 0 });
        await pay("u1", 10);
        f.setUsage([{ model: "claude-opus-5-5", cost_usd: 1, ...none, input_tokens: 1_000_000 }]); // $1 stored + $4 at today's price
        assert.ok(Math.abs((await svc.wallet("u1", true)).balanceUsd - (10 - 5.5)) < 1e-9);
    });

    it("credits a payment once when Checkout and the webhook both confirm it", async () => {
        const { svc, f, pay, webhook } = setup();
        const { order, paymentId } = await pay("u1", 10);
        const r = await webhook({ event: "payment.captured", payload: { payment: { entity: { id: paymentId, order_id: order.orderId, amount: order.amount, currency: "INR" } } } }, "evt_1");
        assert.equal(r.handled, true);
        assert.equal(f.ledger.filter((x) => x.kind === "topup").length, 1);
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 8);
        assert.equal((await webhook({ event: "payment.captured", payload: {} }, "evt_1")).reason, "duplicate");
    });

    it("credits from the webhook alone (tab closed before Checkout returned)", async () => {
        const { svc, webhook } = setup();
        const o = await svc.startTopup("u1", null, 5);
        await webhook({ event: "order.paid", payload: { payment: { entity: { id: "pay_x", order_id: o.orderId, amount: o.amount, currency: "INR" } } } }, "evt_2");
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 3);
    });

    it("refuses a payment that doesn't match its order, and a bad signature", async () => {
        const { svc, f, webhook } = setup();
        const o = await svc.startTopup("u1", null, 20);
        const r = await webhook({ event: "payment.captured", payload: { payment: { entity: { id: "pay_low", order_id: o.orderId, amount: 100, currency: "INR" } } } }, "evt_3");
        assert.equal(r.reason, "amount mismatch");
        assert.equal(f.ledger.length, 0);
        await assert.rejects(svc.verifyTopup("u1", { razorpay_order_id: o.orderId, razorpay_payment_id: "p", razorpay_signature: "bad" }), /verification failed/);
        await assert.rejects(svc.startTopup("u1", null, 7), /Choose one of/);
    });

    it("takes back a refunded share of the credit", async () => {
        const { svc, pay, webhook } = setup({ platformFeeUsd: 0 });
        const { order, paymentId } = await pay("u1", 10);
        await webhook({ event: "refund.processed", payload: { refund: { entity: { id: "rfnd_1", payment_id: paymentId, amount: order.amount / 2 } } } }, "evt_4");
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 5);
    });

    it("never charges exempt users or charges anything while billing is off", async () => {
        const a = setup();
        assert.equal(await a.svc.checkAllowed("owner"), null);
        const b = setup({}, false);
        await b.pay("u1", 5);
        assert.equal(await b.svc.checkAllowed("u1"), null);
        assert.equal((await b.svc.wallet("u1", true)).balanceUsd, 5); // no fee while off
    });

    it("gives the welcome credit once, with no fee until the first top-up", async () => {
        const { svc, f } = setup({ welcomeUsd: 0.5 });
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 0.5);
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 0.5);
        assert.equal(f.ledger.filter((r) => r.kind === "platform_fee").length, 0);
        assert.equal(await svc.checkAllowed("u1"), null);
    });

    it("converts packs to paise at the configured rate", () => {
        assert.equal(chargeFor(5, PRICES), 43_000);
        assert.equal(chargeFor(5, { ...PRICES, currency: "USD" }), 500);
    });

    it("shows this month's fee, usage and what was added", async () => {
        const { svc, f, pay } = setup();
        await pay("u1", 10);
        f.setUsage([{ model: "x", cost_usd: 0.75, ...none }]);
        const o = await svc.overview("u1");
        assert.equal(o.balanceUsd, 7.25);
        assert.deepEqual(o.thisMonth, { usageUsd: 0.75, feeUsd: 2, addedUsd: 10 });
        assert.equal(o.platformFee.status, "paid");
        assert.deepEqual(o.activity.map((a) => a.kind), ["platform_fee", "topup"]);
        assert.equal(o.packs[0].amount, 43_000);
    });
});
