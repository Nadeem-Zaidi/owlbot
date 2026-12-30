// Plan + prepaid credit: the $2/month plan (a Razorpay subscription) keeps
// Gluon open; credit only pays for messages ($5 added = $5). A payment
// confirmed twice counts once; refunds, the gate, own keys and the welcome
// credit. In-memory fakes, no DB.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { BillingService } from "../../src/service/billing/billing_service";
import { BillingConfig, chargeFor } from "../../src/service/billing/billing_config";

const none = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
const ENTITLED = ["active", "authenticated", "pending"];
const unix = (d: Date) => Math.floor(d.getTime() / 1000);

function fakeRepo() {
    const ledger: any[] = [];
    const orders = new Map<string, any>();
    const subs = new Map<string, any>();
    const payments: any[] = [];
    const wallets = new Map<string, Date>();
    const events = new Set<string>();
    let usage: any[] = [];
    const keyOf = (e: any) => (e.payment_id ? `p:${e.payment_id}:${e.kind}` : e.kind === "welcome" ? `w:${e.user_id}` : null);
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
        recordPayment: async (p: any) => { payments.push(p); },
        currentPlan: async (u: string) => [...subs.values()].reverse().find((s) => s.user_id === u &&
            (ENTITLED.includes(s.status) || (["cancelled", "completed"].includes(s.status) && s.current_end > new Date()))) ?? null,
        getPlanSubscription: async (id: string) => subs.get(id) ?? null,
        insertPlanSubscription: async (s: any) => { if (!subs.has(s.id)) subs.set(s.id, { ...s, current_start: null, current_end: null, cancel_at_cycle_end: false, created_at: new Date() }); },
        updatePlanSubscription: async (id: string, patch: any) => {
            const s = subs.get(id); if (!s) return;
            for (const [k, v] of Object.entries(patch)) if (v !== null && v !== undefined) s[k] = v;
        },
        expireUnpaidPlans: async () => {},
        lastPlanPayment: async (u: string) => payments.filter((p) => p.user_id === u && p.kind === "platform").at(-1) ?? null,
        claimEvent: async (id: string) => (events.has(id) ? false : (events.add(id), true)),
        releaseEvent: async (id: string) => { events.delete(id); },
        usageSince: async () => usage,
    };
    return { repo, ledger, subs, payments, setUsage: (u: any[]) => { usage = u; } };
}

const PRICES: BillingConfig = { planUsd: 2, razorpayPlanId: "plan_gluon", packsUsd: [5, 10, 20], currency: "INR", usdInr: 86, markupPct: 0, welcomeUsd: 0, lowBalanceUsd: 1 };

function setup(over: Partial<BillingConfig> = {}, enforce = true) {
    const f = fakeRepo();
    let n = 0;
    const periodEnd = new Date(Date.now() + 30 * 86_400_000);
    const razorpay = {
        orders: { create: async (b: any) => ({ id: `order_${++n}`, ...b }) },
        subscriptions: {
            create: async () => ({ id: `sub_${++n}`, status: "created" }),
            fetch: async () => ({ status: "active", current_start: unix(new Date()), current_end: unix(periodEnd) }),
            cancel: async () => ({ status: "active" }),
        },
    };
    const svc = new BillingService(f.repo as any,
        { keyId: "rzp_test", keySecret: "secret", webhookSecret: "whsec", enforce, exemptEmails: ["owner@example.com"] },
        razorpay, () => ({ ...PRICES, ...over }));
    const sign = (a: string, b: string) => createHmac("sha256", "secret").update(`${a}|${b}`).digest("hex");
    const pay = async (user: string, usd: number, paymentId = `pay_${usd}_${Math.random()}`) => {
        const o = await svc.startTopup(user, null, usd);
        await svc.verifyTopup(user, { razorpay_order_id: o.orderId, razorpay_payment_id: paymentId, razorpay_signature: sign(o.orderId, paymentId) });
        return { order: o, paymentId };
    };
    const subscribe = async (user: string) => {
        const p = await svc.startPlan(user, null);
        await svc.verifyPlan(user, { razorpay_subscription_id: p.subscriptionId, razorpay_payment_id: `pay_plan_${p.subscriptionId}`, razorpay_signature: sign(`pay_plan_${p.subscriptionId}`, p.subscriptionId) });
        return p.subscriptionId;
    };
    const webhook = (body: any, id: string) => {
        const raw = Buffer.from(JSON.stringify(body));
        return svc.handleWebhook(raw, createHmac("sha256", "whsec").update(raw).digest("hex"), id);
    };
    return { svc, f, pay, subscribe, webhook, periodEnd };
}

describe("plan + credit", () => {
    it("needs the plan before anything, with a clear message", async () => {
        const { svc, pay } = setup();
        await pay("u1", 5);
        assert.match(String(await svc.checkAllowed("u1")), /Start your Gluon plan/);
        assert.match(String(await svc.checkAllowed("u1", 0, { byok: true })), /Start your Gluon plan/);
    });

    it("keeps the plan and credit separate: $5 added is $5 to spend", async () => {
        const { svc, f, pay, subscribe } = setup();
        await subscribe("u1");
        await pay("u1", 5);
        const w = await svc.wallet("u1", true);
        assert.equal(w.planActive, true);
        assert.equal(w.balanceUsd, 5);
        assert.equal(f.ledger.some((r) => r.kind === "platform_fee"), false);
        assert.equal(await svc.checkAllowed("u1"), null);
        assert.equal(f.payments.filter((p) => p.kind === "platform").length, 1);
    });

    it("with the plan but no credit, only the user's own key works", async () => {
        const { svc, subscribe } = setup();
        await subscribe("u1");
        assert.match(String(await svc.checkAllowed("u1")), /out of credit/);
        assert.equal(await svc.checkAllowed("u1", 0, { byok: true }), null);
    });

    it("takes usage off the credit and stops at zero", async () => {
        const { svc, f, pay, subscribe } = setup();
        await subscribe("u1");
        await pay("u1", 5);
        f.setUsage([{ model: "claude-opus-5-5", cost_usd: 1.25, ...none }]);
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 3.75);
        f.setUsage([{ model: "claude-opus-5-5", cost_usd: 5.5, ...none }]);
        await svc.wallet("u1", true);
        assert.match(String(await svc.checkAllowed("u1")), /out of credit/);
    });

    it("a cancelled plan works until the paid month ends, and a halted one stops", async () => {
        const { svc, f, subscribe, pay, webhook } = setup();
        const id = await subscribe("u1");
        await pay("u1", 5);
        await svc.cancelPlan("u1");
        assert.equal((await svc.overview("u1")).plan.status, "ending");
        assert.equal(await svc.checkAllowed("u1"), null);
        f.subs.get(id).cancel_at_cycle_end = false;
        await webhook({ event: "subscription.halted", payload: { subscription: { entity: { id, status: "halted" } } } }, "evt_h");
        await svc.wallet("u1", true);
        assert.match(String(await svc.checkAllowed("u1")), /Start your Gluon plan/);
    });

    it("renews from the webhook and records the payment", async () => {
        const { svc, f, subscribe, webhook } = setup();
        const id = await subscribe("u1");
        const next = new Date(Date.now() + 60 * 86_400_000);
        await webhook({ event: "subscription.charged", payload: {
            subscription: { entity: { id, status: "active", current_start: unix(new Date()), current_end: unix(next) } },
            payment: { entity: { id: "pay_renew", amount: 17_200, currency: "INR", status: "captured" } },
        } }, "evt_r");
        const o = await svc.overview("u1");
        assert.equal(o.plan.status, "active");
        assert.equal(new Date(o.plan.renewsAt!).getTime(), unix(next) * 1000);
        assert.equal(f.payments.filter((p) => p.kind === "platform").length, 2);
    });

    it("won't start a second plan while one is active", async () => {
        const { svc, subscribe } = setup();
        await subscribe("u1");
        await assert.rejects(svc.startPlan("u1", null), /already active/);
    });

    it("credits a top-up once when Checkout and the webhook both confirm it", async () => {
        const { svc, f, pay, webhook } = setup();
        const { order, paymentId } = await pay("u1", 10);
        const r = await webhook({ event: "payment.captured", payload: { payment: { entity: { id: paymentId, order_id: order.orderId, amount: order.amount, currency: "INR" } } } }, "evt_1");
        assert.equal(r.handled, true);
        assert.equal(f.ledger.filter((x) => x.kind === "topup").length, 1);
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 10);
        assert.equal((await webhook({ event: "payment.captured", payload: {} }, "evt_1")).reason, "duplicate");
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
        const { svc, pay, webhook } = setup();
        const { order, paymentId } = await pay("u1", 10);
        await webhook({ event: "refund.processed", payload: { refund: { entity: { id: "rfnd_1", payment_id: paymentId, amount: order.amount / 2 } } } }, "evt_4");
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 5);
    });

    it("never limits exempt users, or anyone while billing is off", async () => {
        assert.equal(await setup().svc.checkAllowed("owner"), null);
        assert.equal(await setup({}, false).svc.checkAllowed("u1"), null);
    });

    it("gives the welcome credit once", async () => {
        const { svc } = setup({ welcomeUsd: 0.5 });
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 0.5);
        assert.equal((await svc.wallet("u1", true)).balanceUsd, 0.5);
    });

    it("converts prices to paise at the configured rate", () => {
        assert.equal(chargeFor(5, PRICES), 43_000);
        assert.equal(chargeFor(2, PRICES), 17_200);
        assert.equal(chargeFor(5, { ...PRICES, currency: "USD" }), 500);
    });

    it("shows the plan, the credit and this month's usage", async () => {
        const { svc, f, pay, subscribe } = setup();
        await subscribe("u1");
        await pay("u1", 10);
        f.setUsage([{ model: "x", cost_usd: 0.75, ...none }]);
        const o = await svc.overview("u1");
        assert.equal(o.balanceUsd, 9.25);
        assert.deepEqual(o.thisMonth, { usageUsd: 0.75, addedUsd: 10 });
        assert.equal(o.plan.status, "active");
        assert.equal(o.plan.amount, 17_200);
        assert.equal(o.plan.available, true);
        assert.deepEqual(o.activity.map((a) => a.kind), ["topup"]);
    });
});
