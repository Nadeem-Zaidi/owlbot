import { IDatabaseAdapter } from "../database/idatabaseadapter";

export type LedgerKind = "topup" | "welcome" | "platform_fee" | "refund" | "adjustment";

export interface LedgerRow {
    id: number;
    user_id: string;
    kind: LedgerKind;
    amount_usd: number;
    period: string | null;
    payment_id: string | null;
    note: string | null;
    created_at: Date;
}

export interface OrderRow {
    id: string;
    user_id: string;
    credit_usd: number;
    amount: number;      // paise or cents
    currency: string;
    status: string;      // created | paid | failed
    payment_id: string | null;
    created_at: Date;
}

// The $2/month plan: a Razorpay subscription (table billing_subscriptions).
export interface SubscriptionRow {
    id: string;
    user_id: string;
    status: string;
    current_start: Date | null;
    current_end: Date | null;
    cancel_at_cycle_end: boolean;
    created_at: Date;
}

// Statuses that keep the plan on. Razorpay keeps "pending" while it retries a
// failed renewal, so the user isn't locked out during the retries.
const ENTITLED = ["active", "authenticated", "pending"];

// One model's usage in a period: cost_usd of rows with a stored cost, tokens of the rest.
export type UsageForQuota = {
    model: string | null;
    cost_usd: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
};

export class BillingRepository {
    constructor(private db: IDatabaseAdapter) {}

    async touchAccount(userId: string, email: string | null | undefined): Promise<void> {
        await this.db.query(
            `INSERT INTO billing_accounts (user_id, email) VALUES ($1, $2)
             ON CONFLICT (user_id) DO UPDATE SET email = COALESCE(EXCLUDED.email, billing_accounts.email), updated_at = now()`,
            [userId, email ?? null]
        );
    }

    async emailOf(userId: string): Promise<string | null> {
        const { rows } = await this.db.query<{ email: string | null }>(`SELECT email FROM billing_accounts WHERE user_id = $1`, [userId]);
        return rows[0]?.email ?? null;
    }

    // ── plan ──
    // The subscription that currently gives the user the plan: entitled, or
    // cancelled but still inside the month already paid for.
    async currentPlan(userId: string): Promise<SubscriptionRow | null> {
        const { rows } = await this.db.query<SubscriptionRow>(
            `SELECT id, user_id, status, current_start, current_end, cancel_at_cycle_end, created_at FROM billing_subscriptions
             WHERE user_id = $1 AND plan = 'platform'
               AND (status = ANY($2) OR (status IN ('cancelled', 'completed') AND current_end > now()))
             ORDER BY created_at DESC LIMIT 1`, [userId, ENTITLED]);
        return rows[0] ?? null;
    }

    async getPlanSubscription(id: string): Promise<SubscriptionRow | null> {
        const { rows } = await this.db.query<SubscriptionRow>(
            `SELECT id, user_id, status, current_start, current_end, cancel_at_cycle_end, created_at FROM billing_subscriptions
             WHERE id = $1 AND plan = 'platform'`, [id]);
        return rows[0] ?? null;
    }

    async insertPlanSubscription(s: { id: string; user_id: string; razorpay_plan_id: string; status: string }): Promise<void> {
        await this.db.query(
            `INSERT INTO billing_subscriptions (id, user_id, plan, period, razorpay_plan_id, status) VALUES ($1, $2, 'platform', 'monthly', $3, $4)
             ON CONFLICT (id) DO NOTHING`, [s.id, s.user_id, s.razorpay_plan_id, s.status]);
    }

    async updatePlanSubscription(id: string, patch: { status?: string; current_start?: Date | null; current_end?: Date | null; cancel_at_cycle_end?: boolean }): Promise<void> {
        await this.db.query(
            `UPDATE billing_subscriptions SET
                status = COALESCE($2, status),
                current_start = COALESCE($3, current_start),
                current_end = COALESCE($4, current_end),
                cancel_at_cycle_end = COALESCE($5, cancel_at_cycle_end),
                updated_at = now()
             WHERE id = $1`,
            [id, patch.status ?? null, patch.current_start ?? null, patch.current_end ?? null, patch.cancel_at_cycle_end ?? null]);
    }

    // Checkouts started but never paid stop counting after an hour.
    async expireUnpaidPlans(userId: string): Promise<void> {
        await this.db.query(
            `UPDATE billing_subscriptions SET status = 'abandoned', updated_at = now()
             WHERE user_id = $1 AND status = 'created' AND created_at < now() - interval '1 hour'`, [userId]);
    }

    async lastPlanPayment(userId: string): Promise<{ amount: number; currency: string; created_at: Date } | null> {
        const { rows } = await this.db.query<{ amount: number; currency: string; created_at: Date }>(
            `SELECT amount, currency, created_at FROM billing_payments
             WHERE user_id = $1 AND plan = 'platform' AND status = 'captured' ORDER BY created_at DESC LIMIT 1`, [userId]);
        return rows[0] ?? null;
    }

    // ── wallet ──
    // Creates the wallet on first use; true when it was created just now.
    async openWallet(userId: string): Promise<{ startedAt: Date; created: boolean }> {
        const ins = await this.db.query<{ started_at: Date }>(
            `INSERT INTO credit_wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING RETURNING started_at`, [userId]);
        if (ins.rows[0]) return { startedAt: new Date(ins.rows[0].started_at), created: true };
        const { rows } = await this.db.query<{ started_at: Date }>(`SELECT started_at FROM credit_wallets WHERE user_id = $1`, [userId]);
        return { startedAt: new Date(rows[0].started_at), created: false };
    }

    // Sum of the ledger, and whether the user ever topped up.
    async ledgerTotals(userId: string): Promise<{ credit_usd: number; paid: boolean }> {
        const { rows } = await this.db.query<{ credit_usd: number; paid: boolean }>(
            `SELECT COALESCE(SUM(amount_usd), 0)::float AS credit_usd, COALESCE(bool_or(kind = 'topup'), false) AS paid
             FROM credit_ledger WHERE user_id = $1`, [userId]);
        return rows[0] ?? { credit_usd: 0, paid: false };
    }

    // Adds a ledger row unless its unique key (payment, monthly fee, welcome) already exists. true if added.
    async addLedger(e: { user_id: string; kind: LedgerKind; amount_usd: number; period?: string | null; payment_id?: string | null; note?: string | null }): Promise<boolean> {
        const { rows } = await this.db.query(
            `INSERT INTO credit_ledger (user_id, kind, amount_usd, period, payment_id, note) VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT DO NOTHING RETURNING id`,
            [e.user_id, e.kind, e.amount_usd, e.period ?? null, e.payment_id ?? null, e.note ?? null]);
        return rows.length > 0;
    }

    async ledger(userId: string, limit = 20): Promise<LedgerRow[]> {
        const { rows } = await this.db.query<LedgerRow>(
            `SELECT id, user_id, kind, amount_usd::float AS amount_usd, period, payment_id, note, created_at
             FROM credit_ledger WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`, [userId, limit]);
        return rows;
    }

    // ── top-up orders ──
    async insertOrder(o: Pick<OrderRow, "id" | "user_id" | "credit_usd" | "amount" | "currency">): Promise<void> {
        await this.db.query(
            `INSERT INTO credit_orders (id, user_id, credit_usd, amount, currency) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
            [o.id, o.user_id, o.credit_usd, o.amount, o.currency]);
    }

    async getOrder(id: string): Promise<OrderRow | null> {
        const { rows } = await this.db.query<OrderRow>(
            `SELECT id, user_id, credit_usd::float AS credit_usd, amount::float AS amount, currency, status, payment_id, created_at
             FROM credit_orders WHERE id = $1`, [id]);
        return rows[0] ?? null;
    }

    async orderByPayment(paymentId: string): Promise<OrderRow | null> {
        const { rows } = await this.db.query<{ id: string }>(`SELECT id FROM credit_orders WHERE payment_id = $1`, [paymentId]);
        return rows[0] ? this.getOrder(rows[0].id) : null;
    }

    async markOrder(id: string, status: string, paymentId: string | null): Promise<void> {
        await this.db.query(
            `UPDATE credit_orders SET status = $2, payment_id = COALESCE($3, payment_id), updated_at = now() WHERE id = $1`,
            [id, status, paymentId]);
    }

    // kind: "credit" (a top-up) or "platform" (a plan payment).
    async recordPayment(p: { payment_id: string; user_id: string; amount: number; currency: string; status: string; kind: "credit" | "platform"; subscription_id?: string | null }): Promise<void> {
        await this.db.query(
            `INSERT INTO billing_payments (payment_id, user_id, subscription_id, plan, amount, currency, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (payment_id) DO UPDATE SET status = EXCLUDED.status`,
            [p.payment_id, p.user_id, p.subscription_id ?? null, p.kind, p.amount, p.currency, p.status]);
    }

    // ── webhooks ──
    // true the first time an event id is seen.
    async claimEvent(eventId: string, type: string): Promise<boolean> {
        const { rows } = await this.db.query(
            `INSERT INTO billing_events (event_id, type) VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
            [eventId, type]
        );
        return rows.length > 0;
    }

    async releaseEvent(eventId: string): Promise<void> {
        await this.db.query(`DELETE FROM billing_events WHERE event_id = $1`, [eventId]);
    }

    // ── usage ──
    // Usage since `since` (all features), per model: the stored cost of rows
    // that have one, and the tokens of rows that don't (recorded before costs
    // were stored, or an unpriced model). Usage on the user's own API keys
    // (BYOK) is excluded: they pay their provider directly.
    async usageSince(userId: string, since: Date): Promise<UsageForQuota[]> {
        const { rows } = await this.db.query<UsageForQuota>(
            `SELECT model,
                    COALESCE(SUM(cost_usd), 0)::float AS cost_usd,
                    COALESCE(SUM(input_tokens) FILTER (WHERE cost_usd IS NULL), 0)::bigint::float AS input_tokens,
                    COALESCE(SUM(output_tokens) FILTER (WHERE cost_usd IS NULL), 0)::bigint::float AS output_tokens,
                    COALESCE(SUM(cache_read_tokens) FILTER (WHERE cost_usd IS NULL), 0)::bigint::float AS cache_read_tokens,
                    COALESCE(SUM(cache_write_tokens) FILTER (WHERE cost_usd IS NULL), 0)::bigint::float AS cache_write_tokens
             FROM token_usage WHERE user_id = $1 AND created_at >= $2 AND NOT byok
             GROUP BY model`,
            [userId, since]
        );
        return rows;
    }
}
