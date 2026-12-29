import { IDatabaseAdapter } from "../../database/idatabaseadapter";
import { PriceRepository, PriceRow } from "../../repository/price_repository";
import { Price, SEED_PRICES, normalizeModelId, setPriceLookup } from "../usage_pricing";
import { DailyBill, FetchFn, ListedPrice, fetchAnthropicBill, fetchListedPrices, fetchOpenAIBill } from "./price_sources";

// Changes up to this size (largest of input/output/cache) are applied by the
// daily sync on their own; bigger ones wait for the owner's approval.
const AUTO_APPLY = Number(process.env.PRICE_AUTO_APPLY_PCT ?? 20) / 100;
// A bill check differing by more than this is flagged (and logged).
export const RECONCILE_FLAG_PCT = Number(process.env.RECONCILE_FLAG_PCT ?? 5);
// Days that small aren't worth flagging: a few cents of rounding is noise.
const RECONCILE_MIN_USD = 0.5;
const REFRESH_MS = 5 * 60_000;         // other processes pick up price edits within this
const DAILY_MS = 24 * 60 * 60_000;
const FIRST_RUN_MS = 2 * 60_000;        // after start, so a deploy isn't slowed down
const SYNC_LOCK = 727274003;

export type SyncReport = {
    checkedAt: Date;
    checked: number;
    unchanged: string[];
    applied: { model: string; changePct: number }[];
    pending: { model: string; changePct: number }[];
    added: string[];
    notListed: string[];
    error?: string;
};

export type ReconcileReport = {
    checkedAt: Date;
    rows: { day: string; provider: string; billedUsd: number; recordedUsd: number; diffPct: number | null; flagged: boolean }[];
    skipped: string[];   // providers with no admin key
    errors: string[];
};

type Deps = {
    db: IDatabaseAdapter;
    repo?: PriceRepository;
    // Models the app offers (always checked by the sync, even before first use).
    platformModels?: () => string[];
    fetchFn?: FetchFn;
    env?: NodeJS.ProcessEnv;
};

const FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function validPrice(p: any): Price {
    const out = {} as Price;
    for (const f of FIELDS) {
        const n = Number(p?.[f]);
        if (!Number.isFinite(n) || n < 0 || n > 10_000) throw Object.assign(new Error(`${f} must be a number of dollars per million tokens (0–10000)`), { status: 400 });
        out[f] = round6(n);
    }
    return out;
}

// The largest relative change across the four prices (0.25 = 25%).
export function changeOf(from: Price, to: Price): number {
    let max = 0;
    for (const f of FIELDS) {
        const a = from[f], b = to[f];
        if (a === b) continue;
        max = Math.max(max, a === 0 ? 1 : Math.abs(b - a) / a);
    }
    return max;
}

// A listed price filled in to a full one: cache prices the list doesn't give
// keep today's value, else the usual rule (Claude: read 0.1×, write 1.25×
// input; others: read 0.5×, no write surcharge).
export function fullPrice(model: string, listed: ListedPrice, current?: Price): Price {
    const claude = model.startsWith("claude");
    return {
        input: listed.input,
        output: listed.output,
        cacheRead: round6(listed.cacheRead ?? current?.cacheRead ?? listed.input * (claude ? 0.1 : 0.5)),
        cacheWrite: round6(listed.cacheWrite ?? current?.cacheWrite ?? listed.input * (claude ? 1.25 : 1)),
    };
}

const pct = (r: number) => Math.round(r * 1000) / 10;

export class PriceBook {
    private prices = new Map<string, PriceRow>();
    private timers: NodeJS.Timeout[] = [];
    readonly repo: PriceRepository;
    lastSync: SyncReport | null = null;
    lastReconcile: ReconcileReport | null = null;

    constructor(private deps: Deps) {
        this.repo = deps.repo ?? new PriceRepository(deps.db);
    }

    private get env() { return this.deps.env ?? process.env; }

    // Fills the table the first time, loads it and becomes the app's price list.
    async init(): Promise<void> {
        const added = await this.repo.seed(SEED_PRICES);
        if (added) console.log(`[prices] seeded ${added} model price(s)`);
        await this.reload();
        setPriceLookup((id) => this.prices.get(id));
        const t = setInterval(() => void this.reload().catch((e) => console.warn("[prices] reload failed:", e?.message ?? e)), REFRESH_MS);
        t.unref?.();
        this.timers.push(t);
    }

    async reload(): Promise<void> {
        const rows = await this.repo.current();
        this.prices = new Map(rows.map((r) => [r.model, r]));
    }

    get(model: string): PriceRow | undefined {
        return this.prices.get(normalizeModelId(model));
    }

    current(): PriceRow[] {
        return [...this.prices.values()].sort((a, b) => a.model.localeCompare(b.model));
    }

    // ── owner edits ─────────────────────────────────────────────────
    async setPrice(input: { model: string; effectiveFrom?: string | Date | null; note?: string | null } & Partial<Price>, by: string): Promise<PriceRow> {
        const model = normalizeModelId(String(input.model ?? ""));
        if (!/^[a-z0-9][a-z0-9._-]{1,99}$/.test(model)) throw Object.assign(new Error("Enter the model id, e.g. claude-sonnet-5-6"), { status: 400 });
        let effectiveFrom: Date | undefined;
        if (input.effectiveFrom) {
            effectiveFrom = new Date(input.effectiveFrom);
            if (Number.isNaN(effectiveFrom.getTime())) throw Object.assign(new Error("effectiveFrom must be a date"), { status: 400 });
            // Stored costs never change, so a price can't start in the past.
            if (effectiveFrom.getTime() < Date.now()) effectiveFrom = undefined;
        }
        const row = await this.repo.insert({
            ...validPrice(input), model, source: "manual", status: "active", effectiveFrom,
            note: input.note ? String(input.note).slice(0, 500) : null, createdBy: by,
        });
        await this.repo.dropPending(model);   // the owner's price wins over open suggestions
        await this.reload();
        return row;
    }

    async decide(id: number, approve: boolean, by: string): Promise<PriceRow> {
        const row = await this.repo.decide(id, approve ? "active" : "rejected", by);
        if (!row) throw Object.assign(new Error("That suggestion was already handled"), { status: 409 });
        await this.reload();
        return row;
    }

    // ── daily sync with the public price list ───────────────────────
    async sync(): Promise<SyncReport> {
        const report: SyncReport = { checkedAt: new Date(), checked: 0, unchanged: [], applied: [], pending: [], added: [], notListed: [] };
        try {
            const listed = await fetchListedPrices(this.deps.fetchFn);
            const inUse = await this.repo.modelsInUse();
            const models = new Set<string>([
                ...this.prices.keys(),
                ...(this.deps.platformModels?.() ?? []),
                ...inUse.map((m) => m.model),
            ].map(normalizeModelId));
            const pendingByModel = new Map((await this.repo.pending()).map((p) => [p.model, p]));

            for (const model of models) {
                report.checked++;
                const offer = listed.get(model) ?? listed.get(model.replace(/\./g, "-"));
                if (!offer) { report.notListed.push(model); continue; }
                const current = this.prices.get(model);
                const next = fullPrice(model, offer, current);

                if (!current) {
                    // A model in use with no price at all: anything beats no cost.
                    await this.repo.insert({ ...next, model, source: "sync", status: "active", note: "added from the public price list", createdBy: "sync" });
                    report.added.push(model);
                    continue;
                }
                const change = changeOf(current, next);
                if (change < 0.005) { report.unchanged.push(model); continue; }

                const open = pendingByModel.get(model);
                if (open && changeOf(open, next) < 0.005) { report.pending.push({ model, changePct: pct(change) }); continue; }

                // Small moves are applied, unless the owner set this price by hand.
                const auto = change <= AUTO_APPLY && current.source !== "manual";
                await this.repo.dropPending(model);
                await this.repo.insert({
                    ...next, model, source: "sync", status: auto ? "active" : "pending", createdBy: "sync",
                    note: `public price list: ${change > 0 ? "changed" : "same"} by ${pct(change)}%`
                        + (auto ? "" : current.source === "manual" ? " (you set this price by hand)" : " (large change)"),
                });
                (auto ? report.applied : report.pending).push({ model, changePct: pct(change) });
            }
            await this.reload();
        } catch (err: any) {
            report.error = err?.message ?? String(err);
            console.warn("[prices] sync failed:", report.error);
        }
        this.lastSync = report;
        if (report.applied.length || report.added.length || report.pending.length) {
            console.log(`[prices] sync: ${report.applied.length} updated, ${report.added.length} added, ${report.pending.length} waiting for approval`);
        }
        return report;
    }

    // ── daily check against what the providers billed ───────────────
    // Yesterday and the two days before (bills can arrive late), UTC.
    async reconcile(days = 3): Promise<ReconcileReport> {
        const report: ReconcileReport = { checkedAt: new Date(), rows: [], skipped: [], errors: [] };
        const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
        const from = new Date(today.getTime() - days * 86_400_000);
        const env = this.env;

        const sources: { provider: string; recordedAs: string[]; key?: string; fetch: (key: string) => Promise<DailyBill> }[] = [
            {
                provider: "anthropic", recordedAs: ["anthropic"], key: env.ANTHROPIC_ADMIN_KEY,
                fetch: (k) => fetchAnthropicBill(k, from, today, { workspaceId: env.ANTHROPIC_COST_WORKSPACE_ID || undefined, fetchFn: this.deps.fetchFn }),
            },
            {
                provider: "openai", recordedAs: ["openai"], key: env.OPENAI_ADMIN_KEY,
                fetch: (k) => fetchOpenAIBill(k, from, today, { projectId: env.OPENAI_COST_PROJECT_ID || undefined, fetchFn: this.deps.fetchFn }),
            },
        ];

        for (const s of sources) {
            if (!s.key) { report.skipped.push(s.provider); continue; }
            try {
                const bill = await s.fetch(s.key);
                for (const [day, billed] of [...bill.entries()].sort()) {
                    if (day >= today.toISOString().slice(0, 10)) continue;   // today isn't finished
                    const recorded = await this.repo.recordedCost(s.recordedAs, day);
                    const diffPct = billed > 0 ? Math.round(((recorded - billed) / billed) * 10_000) / 100 : null;
                    const flagged = isFlagged(billed, recorded, diffPct);
                    await this.repo.saveReconciliation({ day, provider: s.provider, billedUsd: round6(billed), recordedUsd: round6(recorded), diffPct });
                    report.rows.push({ day, provider: s.provider, billedUsd: billed, recordedUsd: recorded, diffPct, flagged });
                    if (flagged) console.warn(`[prices] ${s.provider} ${day}: billed $${billed.toFixed(2)}, recorded $${recorded.toFixed(2)} (${diffPct ?? "n/a"}%)`);
                }
            } catch (err: any) {
                report.errors.push(`${s.provider}: ${err?.message ?? err}`);
                console.warn(`[prices] bill check for ${s.provider} failed:`, err?.message ?? err);
            }
        }
        this.lastReconcile = report;
        return report;
    }

    // Once a day in one process (main.ts calls this only where jobs run; the
    // lock keeps two servers from doing it twice).
    startDailyJobs(): void {
        const run = () => void this.runLocked().catch((e) => console.warn("[prices] daily jobs failed:", e?.message ?? e));
        const first = setTimeout(run, FIRST_RUN_MS);
        const daily = setInterval(run, DAILY_MS);
        first.unref?.(); daily.unref?.();
        this.timers.push(first, daily);
    }

    private async runLocked(): Promise<void> {
        await this.deps.db.withTransaction(async () => {
            const { rows } = await this.deps.db.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock($1) AS ok", [SYNC_LOCK]);
            if (!rows[0]?.ok) return;
            if (this.env.PRICE_SYNC !== "false") await this.sync();
            await this.reconcile();
        });
    }

    stop(): void {
        for (const t of this.timers) clearTimeout(t);
        this.timers = [];
        setPriceLookup(null);
    }
}

export const isFlagged = (billed: number, recorded: number, diffPct: number | null) =>
    Math.max(billed, recorded) >= RECONCILE_MIN_USD && (diffPct === null || Math.abs(diffPct) > RECONCILE_FLAG_PCT);
