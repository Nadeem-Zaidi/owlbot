import { NextFunction, Request, Response, Router } from "express";
import { SearchRepository } from "../repository/search_repository";
import { totalTokens, UsageRepository } from "../repository/usage_repository";
import { chargedCostUsd, priceOf } from "../service/usage_pricing";
import { billingConfig, roundUsd } from "../service/billing/billing_config";

type Handler = (req: Request, res: Response) => Promise<unknown>;

const h = (fn: Handler) => (req: Request, res: Response, _next: NextFunction) => {
    fn(req, res).catch((err) => {
        console.error("[insights] request failed:", err);
        if (!res.headersSent) res.status(500).json({ message: "Something went wrong" });
    });
};

// Adds `usd` to a running total per key.
const tally = (into: Map<string, number>, key: string | null, usd: number) => {
    if (key !== null) into.set(key, (into.get(key) ?? 0) + usd);
};

// /api/search (chat search) and /api/usage (token usage), behind Firebase auth.
export function createInsightsRouters(search: SearchRepository, usage: UsageRepository) {
    const searchRouter = Router();
    searchRouter.get("/", h(async (req, res) => {
        const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
        if (q.length < 2) return res.json({ query: q, results: [] });
        if (q.length > 200) return res.status(400).json({ message: "Search text is too long" });
        const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 30));
        const offset = Math.min(1000, Math.max(0, Math.floor(Number(req.query.offset) || 0)));
        const { results, hasMore } = await search.searchChats(req.user!.sub, q, limit, offset);
        return res.json({ query: q, results, nextOffset: hasMore ? offset + results.length : null });
    }));

    const usageRouter = Router();
    usageRouter.get("/summary", h(async (req, res) => {
        const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
        const [s, slices, autoPicks] = await Promise.all([
            usage.summary(req.user!.sub, days),
            usage.costSlices(req.user!.sub, days),
            usage.autoPicks(req.user!.sub, days).catch(() => []),
        ]);
        // Every amount is priced the way the balance is (chargedCostUsd): stored
        // cost, plus today's price (or the fallback) for rows without one. What
        // the credit paid adds the markup; the user's own keys aren't charged.
        const markup = 1 + billingConfig().markupPct / 100;
        const byDayUsd = new Map<string, number>(), bySourceUsd = new Map<string, number>(), byChatUsd = new Map<string, number>();
        const modelCost = new Map<string, number>();
        let spent = 0, ownKeys = 0;
        for (const x of slices) {
            const cost = chargedCostUsd(x.model, x.stored_usd, x);
            tally(modelCost, `${x.model}|${x.byok ? 1 : 0}`, cost);
            if (x.byok) { ownKeys += cost; continue; }
            const paid = cost * markup;
            spent += paid;
            tally(byDayUsd, x.day, paid);
            tally(bySourceUsd, x.source, paid);
            tally(byChatUsd, x.session_id, paid);
        }
        const usd = (m: Map<string, number>, key: string | null) => roundUsd((key !== null && m.get(key)) || 0);

        const picks = new Map(autoPicks.map((a) => [a.model, a.messages]));
        // Per model: tokens, cost, today's price per 1M tokens (to show the sum), and Auto mode's share.
        const byModel = s.byModel.map((m) => {
            const p = m.model ? priceOf(m.model) : undefined;
            const cost = usd(modelCost, `${m.model}|${m.byok ? 1 : 0}`);
            return {
                ...m,
                total_tokens: totalTokens(m),
                cost_usd: cost,
                charged_usd: m.byok ? 0 : roundUsd(cost * markup),
                priced: !!p,
                price: p ? { input: p.input, output: p.output, cache_read: p.cacheRead, cache_write: p.cacheWrite } : null,
                auto_messages: (m.model && !m.byok && picks.get(m.model)) || 0,
            };
        });
        const topChats = s.topChats
            .map((x) => ({ ...x, total_tokens: totalTokens(x), charged_usd: usd(byChatUsd, x.session_id) }))
            .sort((a, b) => b.charged_usd - a.charged_usd || b.total_tokens - a.total_tokens)
            .slice(0, 10);
        return res.json({
            days,
            markup_pct: billingConfig().markupPct,
            charged_usd: roundUsd(spent),
            own_keys_usd: roundUsd(ownKeys),
            totals: { ...s.totals, total_tokens: totalTokens(s.totals) },
            estimated_cost_usd: roundUsd(spent / markup + ownKeys),
            cost_is_partial: byModel.some((m) => !m.priced),
            byDay: s.byDay.map((d) => ({ ...d, total_tokens: totalTokens(d), charged_usd: usd(byDayUsd, d.day) })),
            byModel,
            bySource: s.bySource.map((x) => ({ ...x, total_tokens: totalTokens(x), charged_usd: usd(bySourceUsd, x.source) })),
            topChats,
        });
    }));
    usageRouter.get("/session/:id", h(async (req, res) => {
        const t = await usage.sessionTotals(req.user!.sub, String(req.params.id));
        return res.json({ ...t, total_tokens: totalTokens(t) });
    }));

    return { searchRouter, usageRouter };
}
