import { IDatabaseAdapter } from "../database/idatabaseadapter";
import type { Price } from "../service/usage_pricing";

export type PriceSource = "seed" | "manual" | "sync";
export type PriceStatus = "active" | "pending" | "rejected";

export type PriceRow = Price & {
    id: number;
    model: string;
    effectiveFrom: Date;
    source: PriceSource;
    status: PriceStatus;
    note: string | null;
    createdBy: string | null;
    createdAt: Date;
    decidedBy: string | null;
    decidedAt: Date | null;
};

export type NewPrice = Price & {
    model: string;
    source: PriceSource;
    status: PriceStatus;
    effectiveFrom?: Date;
    note?: string | null;
    createdBy?: string | null;
};

export type Reconciliation = {
    day: string;            // YYYY-MM-DD (UTC)
    provider: string;
    billedUsd: number;
    recordedUsd: number;
    diffPct: number | null; // (recorded − billed) / billed × 100; null when nothing was billed
    checkedAt: Date;
};

const COLS = `id, model, input_usd::float AS input, output_usd::float AS output, cache_read_usd::float AS "cacheRead",
              cache_write_usd::float AS "cacheWrite", effective_from AS "effectiveFrom", source, status, note,
              created_by AS "createdBy", created_at AS "createdAt", decided_by AS "decidedBy", decided_at AS "decidedAt"`;

export class PriceRepository {
    constructor(private db: IDatabaseAdapter) {}

    // The price in force for each model: its newest active row that has taken effect.
    async current(): Promise<PriceRow[]> {
        const { rows } = await this.db.query<PriceRow>(
            `SELECT DISTINCT ON (model) ${COLS} FROM model_prices
             WHERE status = 'active' AND effective_from <= now()
             ORDER BY model, effective_from DESC, id DESC`);
        return rows;
    }

    // Active rows that take effect later (a price change announced in advance).
    async scheduled(): Promise<PriceRow[]> {
        const { rows } = await this.db.query<PriceRow>(
            `SELECT ${COLS} FROM model_prices WHERE status = 'active' AND effective_from > now() ORDER BY effective_from`);
        return rows;
    }

    async pending(): Promise<PriceRow[]> {
        const { rows } = await this.db.query<PriceRow>(
            `SELECT ${COLS} FROM model_prices WHERE status = 'pending' ORDER BY created_at DESC`);
        return rows;
    }

    async history(model: string, limit = 50): Promise<PriceRow[]> {
        const { rows } = await this.db.query<PriceRow>(
            `SELECT ${COLS} FROM model_prices WHERE model = $1 ORDER BY effective_from DESC, id DESC LIMIT $2`, [model, limit]);
        return rows;
    }

    async get(id: number): Promise<PriceRow | null> {
        const { rows } = await this.db.query<PriceRow>(`SELECT ${COLS} FROM model_prices WHERE id = $1`, [id]);
        return rows[0] ?? null;
    }

    async insert(p: NewPrice): Promise<PriceRow> {
        const { rows } = await this.db.query<PriceRow>(
            `INSERT INTO model_prices (model, input_usd, output_usd, cache_read_usd, cache_write_usd, effective_from, source, status, note, created_by)
             VALUES ($1, $2, $3, $4, $5, COALESCE($6, now()), $7, $8, $9, $10)
             RETURNING ${COLS}`,
            [p.model, p.input, p.output, p.cacheRead, p.cacheWrite, p.effectiveFrom ?? null, p.source, p.status, p.note ?? null, p.createdBy ?? null]);
        return rows[0];
    }

    // The first price of models that have none yet (once per model, safe when several processes start together).
    async seed(prices: Record<string, Price>): Promise<number> {
        let added = 0;
        for (const [model, p] of Object.entries(prices)) {
            const { rowCount } = await this.db.query(
                `INSERT INTO model_prices (model, input_usd, output_usd, cache_read_usd, cache_write_usd, effective_from, source, status, created_by)
                 SELECT $1, $2, $3, $4, $5, '2000-01-01', 'seed', 'active', 'seed'
                 WHERE NOT EXISTS (SELECT 1 FROM model_prices WHERE model = $1)
                 ON CONFLICT DO NOTHING`,
                [model, p.input, p.output, p.cacheRead, p.cacheWrite]);
            added += rowCount ?? 0;
        }
        return added;
    }

    async decide(id: number, status: "active" | "rejected", by: string): Promise<PriceRow | null> {
        // An approved suggestion takes effect now (not when it was suggested).
        const { rows } = await this.db.query<PriceRow>(
            `UPDATE model_prices SET status = $2, decided_by = $3, decided_at = now(),
                    effective_from = CASE WHEN $2 = 'active' THEN GREATEST(effective_from, now()) ELSE effective_from END
             WHERE id = $1 AND status = 'pending'
             RETURNING ${COLS}`, [id, status, by]);
        return rows[0] ?? null;
    }

    // Older pending suggestions for a model are replaced by a newer one.
    async dropPending(model: string): Promise<void> {
        await this.db.query(`DELETE FROM model_prices WHERE model = $1 AND status = 'pending'`, [model]);
    }

    // Models that were used recently, with how many usage rows have no cost
    // (the admin page lists these so a missing price is easy to spot).
    async modelsInUse(days = 60): Promise<{ model: string; rows: number; uncosted: number; lastUsed: Date }[]> {
        const { rows } = await this.db.query(
            `SELECT model, COUNT(*)::int AS rows, COUNT(*) FILTER (WHERE cost_usd IS NULL)::int AS uncosted, MAX(created_at) AS "lastUsed"
             FROM token_usage WHERE model IS NOT NULL AND created_at >= now() - ($1 || ' days')::interval
             GROUP BY model ORDER BY MAX(created_at) DESC`, [String(days)]);
        return rows as any;
    }

    // What token_usage recorded for the app's own key on one provider and UTC day.
    async recordedCost(providers: string[], day: string): Promise<number> {
        const { rows } = await this.db.query<{ usd: number }>(
            `SELECT COALESCE(SUM(cost_usd), 0)::float AS usd FROM token_usage
             WHERE provider = ANY($1) AND NOT byok
               AND created_at >= ($2::date)::timestamp AT TIME ZONE 'UTC'
               AND created_at < ($2::date + 1)::timestamp AT TIME ZONE 'UTC'`, [providers, day]);
        return rows[0]?.usd ?? 0;
    }

    async saveReconciliation(r: Omit<Reconciliation, "checkedAt">): Promise<void> {
        await this.db.query(
            `INSERT INTO cost_reconciliations (day, provider, billed_usd, recorded_usd, diff_pct, checked_at)
             VALUES ($1, $2, $3, $4, $5, now())
             ON CONFLICT (day, provider) DO UPDATE SET billed_usd = EXCLUDED.billed_usd, recorded_usd = EXCLUDED.recorded_usd,
                                                     diff_pct = EXCLUDED.diff_pct, checked_at = now()`,
            [r.day, r.provider, r.billedUsd, r.recordedUsd, r.diffPct]);
    }

    async reconciliations(days = 30): Promise<Reconciliation[]> {
        const { rows } = await this.db.query<Reconciliation>(
            `SELECT to_char(day, 'YYYY-MM-DD') AS day, provider, billed_usd::float AS "billedUsd", recorded_usd::float AS "recordedUsd",
                    diff_pct::float AS "diffPct", checked_at AS "checkedAt"
             FROM cost_reconciliations WHERE day >= current_date - $1::int ORDER BY day DESC, provider`, [days]);
        return rows;
    }
}
