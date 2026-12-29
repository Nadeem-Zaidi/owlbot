import { createHmac, timingSafeEqual } from "node:crypto";
import Razorpay from "razorpay";
import { BillingRepository, LedgerRow, OrderRow } from "../../repository/billing_repository";
import { AgentError } from "../agents/agent_service";
import { BillingConfig, billingConfig, chargeFor, feePeriod, roundUsd } from "./billing_config";
import { chargedCostUsd } from "../usage_pricing";

// The parts of the Razorpay SDK used here (so tests can pass a fake).
export type RazorpayClient = {
    orders: { create(body: any): Promise<any> };
};

// A user's prepaid credit, in US dollars.
export type WalletStatus = {
    balanceUsd: number;      // what's left: credit added − fees − usage
    creditUsd: number;       // ledger total: top-ups + welcome − fees − refunds
    usageUsd: number;        // charged for usage since the wallet opened
    paid: boolean;           // has topped up at least once
    exempt: boolean;
    allowed: boolean;
    startedAt: Date;
};

const CACHE_MS = 20_000;

const hmac = (secret: string, message: string) => createHmac("sha256", secret).update(message).digest("hex");
const safeEqual = (a: string, b: string) => {
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
};
const monthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const nextMonthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));

const usd = (n: number) => `$${Math.abs(n).toFixed(2)}`;

// What a ledger row means, in words a user understands.
function describe(row: LedgerRow): string {
    switch (row.kind) {
        case "topup": return "Credit added";
        case "welcome": return "Welcome credit";
        case "platform_fee": {
            const [y, m] = (row.period ?? "").split("-").map(Number);
            const month = y && m ? new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }) : "";
            return `Platform fee${month ? ` · ${month}` : ""}`;
        }
        case "refund": return "Refund";
        default: return row.note || "Adjustment";
    }
}

// Prepaid credit: top-ups through Razorpay Orders, usage taken off at its
// stored cost, and a monthly platform fee. Stateless apart from Postgres (plus
// a short status cache), so it scales across several backend instances. Every
// money-in and money-out row has a unique key, so a payment confirmed by both
// Checkout and the webhook, or a fee charged by two instances, counts once.
export class BillingService {
    private razorpay: RazorpayClient | null;
    private cache = new Map<string, { status: WalletStatus; at: number }>();
    private knownUsers = new Set<string>();
    private feeCharged = new Set<string>(); // `${user}:${period}` this process already charged

    constructor(
        private repo: BillingRepository,
        private config = {
            keyId: process.env.RAZORPAY_KEY_ID ?? "",
            keySecret: process.env.RAZORPAY_KEY_SECRET ?? "",
            webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? "",
            // Balances are only enforced (and fees only charged) when this is on.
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

    // ── balance ──
    async wallet(userId: string, fresh = false): Promise<WalletStatus> {
        const cached = this.cache.get(userId);
        if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.status;

        const cfg = this.prices();
        const exempt = await this.isExempt(userId);
        const opened = await this.repo.openWallet(userId);
        if (opened.created && cfg.welcomeUsd > 0) {
            await this.repo.addLedger({ user_id: userId, kind: "welcome", amount_usd: cfg.welcomeUsd });
        }
        let totals = await this.repo.ledgerTotals(userId);
        if (totals.paid && !exempt && this.config.enforce && await this.chargeMonthlyFee(userId, cfg)) {
            totals = await this.repo.ledgerTotals(userId);
        }
        const usageUsd = await this.usageUsd(userId, opened.startedAt, cfg);
        const balanceUsd = roundUsd(totals.credit_usd - usageUsd);
        const status: WalletStatus = {
            balanceUsd, creditUsd: totals.credit_usd, usageUsd, paid: totals.paid, exempt,
            allowed: exempt || balanceUsd > 0, startedAt: opened.startedAt,
        };
        this.cache.set(userId, { status, at: Date.now() });
        return status;
    }

    // Gate used before every model call, and between the calls of a long
    // reply (pendingUsd: model cost of that reply so far, not yet saved).
    // Returns a message when blocked.
    async checkAllowed(userId: string, pendingUsd = 0): Promise<string | null> {
        if (!this.config.enforce) return null;
        const w = await this.wallet(userId);
        if (w.exempt) return null;
        const pending = Math.max(0, pendingUsd) * (1 + this.prices().markupPct / 100);
        if (w.balanceUsd - pending > 0) return null;
        const fee = this.prices().platformFeeUsd;
        if (!w.paid) {
            return `Add credit to start using Owl Bot — it's ${usd(fee)} a month plus what you use. ` +
                `Or pick a model on your own API key (not charged).`;
        }
        const left = roundUsd(w.balanceUsd - pending);
        return `You're out of credit (balance ${left < 0 ? "−" : ""}${usd(left)}). ` +
            `Add credit on the Credits page to keep going, or pick a model on your own API key (not charged).`;
    }

    // ── what the Credits page shows ──
    async overview(userId: string, email?: string | null) {
        await this.repo.touchAccount(userId, email);
        const cfg = this.prices();
        const w = await this.wallet(userId, true);
        const period = feePeriod();
        const since = new Date(Math.max(monthStart().getTime(), w.startedAt.getTime()));
        const [monthUsage, ledger] = await Promise.all([this.usageUsd(userId, since, cfg), this.repo.ledger(userId, 25)]);
        const thisMonth = ledger.filter((r) => new Date(r.created_at) >= monthStart());
        const feePaid = ledger.some((r) => r.kind === "platform_fee" && r.period === period);
        return {
            paymentsEnabled: this.paymentsEnabled,
            enforced: this.config.enforce,
            keyId: this.paymentsEnabled ? this.config.keyId : null, // public key for Razorpay Checkout
            exempt: w.exempt,
            balanceUsd: w.balanceUsd,
            low: !w.exempt && w.balanceUsd < cfg.lowBalanceUsd,
            platformFee: {
                usd: cfg.platformFeeUsd,
                // paid: taken for this month · next: will be taken with the first top-up · off: not charged here
                status: w.exempt || !this.config.enforce || cfg.platformFeeUsd === 0 ? "off" : feePaid ? "paid" : "next",
                nextChargeAt: nextMonthStart(),
            },
            markupPct: cfg.markupPct,
            thisMonth: {
                usageUsd: roundUsd(monthUsage),
                feeUsd: roundUsd(-thisMonth.filter((r) => r.kind === "platform_fee").reduce((s, r) => s + r.amount_usd, 0)),
                addedUsd: roundUsd(thisMonth.filter((r) => r.kind === "topup" || r.kind === "welcome").reduce((s, r) => s + r.amount_usd, 0)),
            },
            packs: cfg.packsUsd.map((p) => ({ usd: p, amount: chargeFor(p, cfg), currency: cfg.currency })),
            activity: ledger.map((r) => ({ id: r.id, kind: r.kind, label: describe(r), amountUsd: r.amount_usd, at: r.created_at })),
        };
    }

    // ── top-up checkout ──
    // Creates a Razorpay order for one of the packs; the web app opens Checkout with it.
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

    // Checkout's success callback. The signature proves Razorpay took this
    // payment for this order; the webhook confirms it again later.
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
        const id = eventId || `${event.event}:${event.created_at}:${refund?.id ?? p?.id ?? ""}`;
        if (!(await this.repo.claimEvent(id, String(event.event ?? "unknown")))) return { handled: false, reason: "duplicate" };

        try {
            switch (event.event) {
                case "payment.captured":
                case "order.paid": {
                    const order = await this.repo.getOrder(String(p?.order_id ?? event.payload?.order?.entity?.id ?? ""));
                    if (!order) return { handled: false, reason: "unknown order" };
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

    // Adds an order's credit once, however many times the payment is confirmed.
    private async credit(order: OrderRow, paymentId: string): Promise<void> {
        const added = await this.repo.addLedger({ user_id: order.user_id, kind: "topup", amount_usd: order.credit_usd, payment_id: paymentId });
        if (added) {
            await this.repo.markOrder(order.id, "paid", paymentId);
            await this.repo.recordPayment({ payment_id: paymentId, user_id: order.user_id, amount: order.amount, currency: order.currency, status: "captured" });
        }
        this.cache.delete(order.user_id);
        await this.wallet(order.user_id, true); // takes this month's fee if it's the first top-up
    }

    // The platform fee for this calendar month, once. true if charged just now.
    private async chargeMonthlyFee(userId: string, cfg: BillingConfig): Promise<boolean> {
        if (cfg.platformFeeUsd <= 0) return false;
        const period = feePeriod();
        const key = `${userId}:${period}`;
        if (this.feeCharged.has(key)) return false;
        const charged = await this.repo.addLedger({ user_id: userId, kind: "platform_fee", amount_usd: -cfg.platformFeeUsd, period });
        this.feeCharged.add(key);
        return charged;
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
