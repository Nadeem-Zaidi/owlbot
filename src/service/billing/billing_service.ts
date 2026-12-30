import { createHmac, timingSafeEqual } from "node:crypto";
import Razorpay from "razorpay";
import { BillingRepository, LedgerRow, OrderRow, SubscriptionRow } from "../../repository/billing_repository";
import { AgentError } from "../agents/agent_service";
import { BillingConfig, billingConfig, chargeFor, roundUsd } from "./billing_config";
import { chargedCostUsd } from "../usage_pricing";

// The parts of the Razorpay SDK used here (so tests can pass a fake).
export type RazorpayClient = {
    orders: { create(body: any): Promise<any> };
    subscriptions: {
        create(body: any): Promise<any>;
        fetch(id: string): Promise<any>;
        cancel(id: string, cancelAtCycleEnd?: boolean): Promise<any>;
    };
};

// A user's plan and prepaid credit.
export type WalletStatus = {
    planActive: boolean;     // the $2/month plan is paid up (or still inside a cancelled month)
    balanceUsd: number;      // credit left: added − refunds − usage
    creditUsd: number;       // ledger total (top-ups, welcome, refunds, adjustments)
    usageUsd: number;        // charged for usage since the wallet opened
    paid: boolean;           // has topped up at least once
    exempt: boolean;
    startedAt: Date;
};

const CACHE_MS = 20_000;
// Razorpay schedules a finite number of renewals up front: ten years of months.
const PLAN_RENEWALS = 120;

const hmac = (secret: string, message: string) => createHmac("sha256", secret).update(message).digest("hex");
const safeEqual = (a: string, b: string) => {
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
};
const toDate = (unix?: number | null) => (unix ? new Date(unix * 1000) : null);
const monthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

const usd = (n: number) => `$${Math.abs(n).toFixed(2)}`;

// What a ledger row means, in words a user understands.
function describe(row: LedgerRow): string {
    switch (row.kind) {
        case "topup": return "Credit added";
        case "welcome": return "Welcome credit";
        case "platform_fee": return "Platform fee"; // older rows, from before the plan
        case "refund": return "Refund";
        default: return row.note || "Adjustment";
    }
}

// Billing is two separate things, so neither is confusing:
//  - the plan: $2 a month through a Razorpay subscription; it keeps Gluon open;
//  - credit: prepaid top-ups through Razorpay Orders; only messages use it.
// Stateless apart from Postgres (plus a short status cache), so it scales
// across several backend instances. Every payment has a unique key, so one
// confirmed by both Checkout and the webhook counts once.
export class BillingService {
    private razorpay: RazorpayClient | null;
    private cache = new Map<string, { status: WalletStatus; at: number }>();
    private knownUsers = new Set<string>();

    constructor(
        private repo: BillingRepository,
        private config = {
            keyId: process.env.RAZORPAY_KEY_ID ?? "",
            keySecret: process.env.RAZORPAY_KEY_SECRET ?? "",
            webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? "",
            // The plan and the balance are only enforced when this is on.
            enforce: process.env.BILLING_ENABLED === "true",
            exemptEmails: (process.env.BILLING_EXEMPT_EMAILS ?? process.env.OWNER_EMAILS ?? "")
                .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean),
        },
        client?: RazorpayClient,
        private prices: () => BillingConfig = billingConfig,
    ) {
        this.razorpay = client ?? (config.keyId && config.keySecret
            ? (new Razorpay({ key_id: config.keyId, key_secret: config.keySecret }) as unknown as RazorpayClient)
            : null);
    }

    get paymentsEnabled() { return !!this.razorpay; }

    // Remembers a signed-in user's email once per process (needed for exemptions).
    async rememberUser(userId: string, email?: string | null): Promise<void> {
        if (!email || this.knownUsers.has(userId)) return;
        this.knownUsers.add(userId);
        await this.repo.touchAccount(userId, email).catch(() => this.knownUsers.delete(userId));
    }

    // ── plan + balance ──
    async wallet(userId: string, fresh = false): Promise<WalletStatus> {
        const cached = this.cache.get(userId);
        if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.status;

        const cfg = this.prices();
        const [exempt, opened, plan] = await Promise.all([
            this.isExempt(userId), this.repo.openWallet(userId), this.repo.currentPlan(userId),
        ]);
        if (opened.created && cfg.welcomeUsd > 0) {
            await this.repo.addLedger({ user_id: userId, kind: "welcome", amount_usd: cfg.welcomeUsd });
        }
        const [totals, usageUsd] = await Promise.all([this.repo.ledgerTotals(userId), this.usageUsd(userId, opened.startedAt, cfg)]);
        const status: WalletStatus = {
            planActive: !!plan, balanceUsd: roundUsd(totals.credit_usd - usageUsd), creditUsd: totals.credit_usd,
            usageUsd, paid: totals.paid, exempt, startedAt: opened.startedAt,
        };
        this.cache.set(userId, { status, at: Date.now() });
        return status;
    }

    // Gate used before every model call, and between the calls of a long
    // reply (pendingUsd: model cost of that reply so far, not yet saved).
    // Everyone needs the plan; credit is only needed for app models (a
    // user's own API key isn't charged). Returns a message when blocked.
    async checkAllowed(userId: string, pendingUsd = 0, opts: { byok?: boolean } = {}): Promise<string | null> {
        if (!this.config.enforce) return null;
        const w = await this.wallet(userId);
        if (w.exempt) return null;
        if (!w.planActive) {
            return `Start your Gluon plan (${usd(this.prices().planUsd)} a month) to keep chatting — it's on the Plan & credit page.`;
        }
        if (opts.byok) return null;
        const pending = Math.max(0, pendingUsd) * (1 + this.prices().markupPct / 100);
        if (w.balanceUsd - pending > 0) return null;
        return `You're out of credit. Add credit on the Plan & credit page to keep going, or pick a model on your own API key.`;
    }

    // ── what the Plan & credit page shows ──
    async overview(userId: string, email?: string | null) {
        await this.repo.touchAccount(userId, email);
        await this.repo.expireUnpaidPlans(userId);
        const cfg = this.prices();
        const w = await this.wallet(userId, true);
        const since = new Date(Math.max(monthStart().getTime(), w.startedAt.getTime()));
        const [monthUsage, ledger, plan, lastPaid] = await Promise.all([
            this.usageUsd(userId, since, cfg), this.repo.ledger(userId, 25), this.repo.currentPlan(userId), this.repo.lastPlanPayment(userId),
        ]);
        const thisMonth = ledger.filter((r) => new Date(r.created_at) >= monthStart());
        return {
            paymentsEnabled: this.paymentsEnabled,
            enforced: this.config.enforce,
            keyId: this.paymentsEnabled ? this.config.keyId : null, // public key for Razorpay Checkout
            exempt: w.exempt,
            plan: {
                priceUsd: cfg.planUsd,
                amount: chargeFor(cfg.planUsd, cfg),
                currency: cfg.currency,
                available: this.paymentsEnabled && !!cfg.razorpayPlanId,
                ...this.planState(plan),
                lastPaidAt: lastPaid?.created_at ?? null,
            },
            balanceUsd: w.balanceUsd,
            low: !w.exempt && w.balanceUsd < cfg.lowBalanceUsd,
            markupPct: cfg.markupPct,
            thisMonth: {
                usageUsd: roundUsd(monthUsage),
                addedUsd: roundUsd(thisMonth.filter((r) => r.kind === "topup" || r.kind === "welcome").reduce((s, r) => s + r.amount_usd, 0)),
            },
            packs: cfg.packsUsd.map((p) => ({ usd: p, amount: chargeFor(p, cfg), currency: cfg.currency })),
            activity: ledger.map((r) => ({ id: r.id, kind: r.kind, label: describe(r), amountUsd: r.amount_usd, at: r.created_at })),
        };
    }

    // active: renews on renewsAt · ending: cancelled, works until endsAt ·
    // retrying: a renewal failed and Razorpay is retrying (still works) · none
    private planState(sub: SubscriptionRow | null) {
        if (!sub) return { status: "none" as const, renewsAt: null, endsAt: null };
        if (sub.cancel_at_cycle_end || sub.status === "cancelled" || sub.status === "completed") {
            return { status: "ending" as const, renewsAt: null, endsAt: sub.current_end };
        }
        return { status: sub.status === "pending" ? "retrying" as const : "active" as const, renewsAt: sub.current_end, endsAt: null };
    }

    // ── the plan (Razorpay subscription) ──
    // Creates the subscription; the web app then opens Checkout with it.
    async startPlan(userId: string, email: string | null | undefined) {
        const razorpay = this.requireRazorpay();
        const cfg = this.prices();
        if (!cfg.razorpayPlanId) throw new AgentError("The monthly plan isn't set up on this server yet (RAZORPAY_PLAN_ID).", 503);
        await this.repo.touchAccount(userId, email);
        const current = await this.repo.currentPlan(userId);
        if (current && !current.cancel_at_cycle_end && current.status !== "cancelled") {
            throw new AgentError("Your plan is already active.", 409);
        }
        const created = await razorpay.subscriptions.create({
            plan_id: cfg.razorpayPlanId, total_count: PLAN_RENEWALS, quantity: 1, customer_notify: 1,
            notes: { user_id: userId, plan: "platform" },
        });
        await this.repo.insertPlanSubscription({ id: created.id, user_id: userId, razorpay_plan_id: cfg.razorpayPlanId, status: created.status ?? "created" });
        return { subscriptionId: created.id as string, keyId: this.config.keyId, priceUsd: cfg.planUsd };
    }

    // Checkout's success callback for the plan. The signature proves the
    // payment came from Razorpay for this subscription.
    async verifyPlan(userId: string, body: any) {
        const paymentId = String(body?.razorpay_payment_id ?? "");
        const subscriptionId = String(body?.razorpay_subscription_id ?? "");
        const signature = String(body?.razorpay_signature ?? "");
        if (!paymentId || !subscriptionId || !signature) throw new AgentError("Missing payment details");
        const sub = await this.repo.getPlanSubscription(subscriptionId);
        if (!sub || sub.user_id !== userId) throw new AgentError("Plan not found", 404);
        if (!safeEqual(hmac(this.config.keySecret, `${paymentId}|${subscriptionId}`), signature)) {
            throw new AgentError("Payment verification failed", 400);
        }
        const remote = await this.requireRazorpay().subscriptions.fetch(subscriptionId).catch(() => null);
        await this.repo.updatePlanSubscription(subscriptionId, {
            status: remote?.status ?? "authenticated",
            current_start: toDate(remote?.current_start),
            current_end: toDate(remote?.current_end),
        });
        const cfg = this.prices();
        await this.repo.recordPayment({ payment_id: paymentId, user_id: userId, subscription_id: subscriptionId, kind: "platform",
            amount: chargeFor(cfg.planUsd, cfg), currency: cfg.currency, status: "captured" });
        this.cache.delete(userId);
        return this.overview(userId);
    }

    // Stops renewal; the plan keeps working until the end of the month already paid.
    async cancelPlan(userId: string) {
        const sub = await this.repo.currentPlan(userId);
        if (!sub) throw new AgentError("You don't have an active plan");
        if (!sub.cancel_at_cycle_end) {
            const remote = await this.requireRazorpay().subscriptions.cancel(sub.id, true);
            await this.repo.updatePlanSubscription(sub.id, { cancel_at_cycle_end: true, status: remote?.status ?? undefined });
        }
        this.cache.delete(userId);
        return this.overview(userId);
    }

    // ── credit top-ups (Razorpay Orders) ──
    async startTopup(userId: string, email: string | null | undefined, usdRaw: unknown) {
        const razorpay = this.requireRazorpay();
        const cfg = this.prices();
        const amountUsd = Number(usdRaw);
        if (!cfg.packsUsd.includes(amountUsd)) throw new AgentError(`Choose one of: ${cfg.packsUsd.map(usd).join(", ")}`);
        await this.repo.touchAccount(userId, email);
        const amount = chargeFor(amountUsd, cfg);
        const order = await razorpay.orders.create({
            amount, currency: cfg.currency,
            receipt: `credit_${Date.now().toString(36)}`,
            notes: { user_id: userId, credit_usd: String(amountUsd) },
        });
        await this.repo.insertOrder({ id: order.id, user_id: userId, credit_usd: amountUsd, amount, currency: cfg.currency });
        return { orderId: order.id as string, keyId: this.config.keyId, amount, currency: cfg.currency, usd: amountUsd };
    }

    // Checkout's success callback for a top-up.
    async verifyTopup(userId: string, body: any) {
        const orderId = String(body?.razorpay_order_id ?? "");
        const paymentId = String(body?.razorpay_payment_id ?? "");
        const signature = String(body?.razorpay_signature ?? "");
        if (!orderId || !paymentId || !signature) throw new AgentError("Missing payment details");
        const order = await this.repo.getOrder(orderId);
        if (!order || order.user_id !== userId) throw new AgentError("Payment not found", 404);
        if (!safeEqual(hmac(this.config.keySecret, `${orderId}|${paymentId}`), signature)) {
            throw new AgentError("Payment verification failed", 400);
        }
        await this.credit(order, paymentId);
        return this.overview(userId);
    }

    // ── webhooks (Razorpay → us) ──
    // `raw` must be the exact request body; the signature is over those bytes.
    async handleWebhook(raw: Buffer, signature: string | undefined, eventId: string | undefined): Promise<{ handled: boolean; reason?: string }> {
        if (!this.config.webhookSecret) throw new AgentError("Webhook secret not configured", 503);
        if (!signature || !safeEqual(hmac(this.config.webhookSecret, raw.toString("utf8")), signature)) {
            throw new AgentError("Invalid webhook signature", 400);
        }
        const event = JSON.parse(raw.toString("utf8"));
        const p = event.payload?.payment?.entity;
        const refund = event.payload?.refund?.entity;
        const sub = event.payload?.subscription?.entity;
        const id = eventId || `${event.event}:${event.created_at}:${refund?.id ?? p?.id ?? sub?.id ?? ""}`;
        if (!(await this.repo.claimEvent(id, String(event.event ?? "unknown")))) return { handled: false, reason: "duplicate" };

        try {
            const type = String(event.event ?? "");
            if (type.startsWith("subscription.")) return await this.onPlanEvent(type, sub, p);
            switch (type) {
                case "payment.captured":
                case "order.paid": {
                    const order = await this.repo.getOrder(String(p?.order_id ?? event.payload?.order?.entity?.id ?? ""));
                    if (!order) return { handled: false, reason: "unknown order" }; // e.g. a plan payment (handled by subscription.charged)
                    if (Number(p?.amount) < order.amount || String(p?.currency ?? order.currency) !== order.currency) {
                        console.error(`[billing] payment ${p?.id} doesn't match order ${order.id}; not credited`);
                        return { handled: false, reason: "amount mismatch" };
                    }
                    await this.credit(order, String(p.id));
                    return { handled: true };
                }
                case "payment.failed": {
                    const order = await this.repo.getOrder(String(p?.order_id ?? ""));
                    if (order && order.status === "created") await this.repo.markOrder(order.id, "failed", String(p?.id ?? "") || null);
                    return { handled: !!order };
                }
                case "refund.processed": {
                    const order = refund?.payment_id ? await this.repo.orderByPayment(String(refund.payment_id)) : null;
                    if (!order || !refund?.id) return { handled: false, reason: "unknown payment" };
                    // A partial refund takes back the same share of the credit.
                    const share = Math.min(1, Number(refund.amount ?? 0) / order.amount);
                    await this.repo.addLedger({ user_id: order.user_id, kind: "refund", amount_usd: -roundUsd(order.credit_usd * share), payment_id: String(refund.id) });
                    this.cache.delete(order.user_id);
                    return { handled: true };
                }
                default:
                    return { handled: false, reason: "ignored" };
            }
        } catch (err) {
            await this.repo.releaseEvent(id).catch(() => {}); // let Razorpay's retry run it again
            throw err;
        }
    }

    // subscription.activated / charged / pending / halted / cancelled / completed …
    private async onPlanEvent(type: string, s: any, p: any): Promise<{ handled: boolean; reason?: string }> {
        if (!s?.id) return { handled: false, reason: "no subscription" };
        let row = await this.repo.getPlanSubscription(String(s.id));
        // Created outside this app (e.g. the dashboard): adopt it if it names the user.
        if (!row && s.notes?.user_id && s.plan_id === this.prices().razorpayPlanId) {
            await this.repo.insertPlanSubscription({ id: s.id, user_id: String(s.notes.user_id), razorpay_plan_id: s.plan_id, status: s.status });
            row = await this.repo.getPlanSubscription(String(s.id));
        }
        if (!row) return { handled: false, reason: "unknown subscription" };
        await this.repo.updatePlanSubscription(row.id, {
            status: s.status,
            current_start: toDate(s.current_start),
            current_end: toDate(s.current_end),
            ...(type === "subscription.cancelled" ? { cancel_at_cycle_end: true } : {}),
        });
        if (p?.id) {
            await this.repo.recordPayment({ payment_id: String(p.id), user_id: row.user_id, subscription_id: row.id, kind: "platform",
                amount: Number(p.amount ?? 0), currency: String(p.currency ?? "INR"), status: String(p.status ?? "captured") });
        }
        this.cache.delete(row.user_id);
        return { handled: true };
    }

    // Adds an order's credit once, however many times the payment is confirmed.
    private async credit(order: OrderRow, paymentId: string): Promise<void> {
        const added = await this.repo.addLedger({ user_id: order.user_id, kind: "topup", amount_usd: order.credit_usd, payment_id: paymentId });
        if (added) {
            await this.repo.markOrder(order.id, "paid", paymentId);
            await this.repo.recordPayment({ payment_id: paymentId, user_id: order.user_id, kind: "credit", amount: order.amount, currency: order.currency, status: "captured" });
        }
        this.cache.delete(order.user_id);
    }

    // What usage since `since` costs the user: stored cost (or today's price
    // for older rows) plus the markup. BYOK usage isn't charged.
    private async usageUsd(userId: string, since: Date, cfg: BillingConfig): Promise<number> {
        const rows = await this.repo.usageSince(userId, since);
        const cost = rows.reduce((sum, r) => sum + chargedCostUsd(r.model, r.cost_usd, r), 0);
        return roundUsd(cost * (1 + cfg.markupPct / 100));
    }

    private async isExempt(userId: string): Promise<boolean> {
        if (!this.config.exemptEmails.length) return false;
        const email = await this.repo.emailOf(userId);
        return !!email && this.config.exemptEmails.includes(email.toLowerCase());
    }

    private requireRazorpay(): RazorpayClient {
        if (!this.razorpay) throw new AgentError("Payments aren't set up on this server yet (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET).", 503);
        return this.razorpay;
    }
}
