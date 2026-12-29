import { NextFunction, Request, Response, Router } from "express";
import { isOwner, ownerEmails } from "../service/agents/owner";
import { SettingsService, TelegramVerifier } from "../service/settings_service";
import { WhatsAppManager } from "../service/whatsapp_manager";
import { TelegramManager } from "../service/telegram_manager";
import { ChannelControl } from "../channels/core/channel_control";
import { PriceBook, RECONCILE_FLAG_PCT, isFlagged } from "../service/pricing/price_book";
import { normalizeModelId, priceTier } from "../service/usage_pricing";
import { AutoRouter } from "../core/routing/auto_router";
import { TIERS, TIER_INFO, defaultConfig } from "../core/routing/auto_routes";
import { BIASES, TASKS } from "../core/routing/classifier";

type Handler = (req: Request, res: Response) => Promise<unknown>;

const h = (fn: Handler) => (req: Request, res: Response, _next: NextFunction) => {
    fn(req, res).catch((err: any) => {
        const status = Number(err?.status ?? err?.statusCode) || 500;
        if (status >= 500) console.error("[admin] request failed:", err);
        if (!res.headersSent) res.status(status).json({ message: status >= 500 ? "Something went wrong" : err?.message ?? "Request failed" });
    });
};

// Owners are listed in OWNER_EMAILS (.env) on purpose: it's the root of trust,
// so it can't be changed from the web app it protects.
const requireOwner = (req: Request, res: Response, next: NextFunction) => {
    if (!isOwner(req.user?.email)) return res.status(403).json({ message: "Only the app owner can change server settings." });
    next();
};

// /api/admin — server settings for the owner (behind Firebase auth).
export function createAdminRouter(
    settings: SettingsService,
    whatsapp: WhatsAppManager,
    telegram?: { manager: TelegramManager; verify: TelegramVerifier },
    // Live state of channels running in another process (ROLE=jobs).
    controls?: { whatsapp?: ChannelControl; telegram?: ChannelControl },
    // Model prices: the live price list, suggestions from the daily sync and bill checks.
    prices?: PriceBook,
    // Auto mode's routes (which model answers which kind of message).
    auto?: AutoRouter,
): Router {
    const r = Router();

    // Lets the web app decide whether to show "Server settings".
    r.get("/me", h(async (req, res) => res.json({ isOwner: isOwner(req.user?.email), ownersConfigured: ownerEmails().length > 0 })));

    const whatsappView = async () => {
        const s = await settings.whatsapp(true);
        const runtime = await liveStatus(whatsapp.status(), controls?.whatsapp);
        return {
            settings: { enabled: s.enabled, selfChat: s.selfChat, adminEmails: s.adminEmails },
            updatedAt: s.updatedAt,
            updatedBy: s.updatedBy,
            runtime: {
                // false when another server (the "jobs" instance) runs WhatsApp;
                // it picks up changes within ~15 seconds.
                hostedHere: runtime.hosted,
                running: runtime.running,
                state: runtime.state,
                botNumber: runtime.state === "connected" ? (runtime as any).botNumber : undefined,
            },
        };
    };

    r.get("/settings/whatsapp", requireOwner, h(async (_req, res) => res.json(await whatsappView())));

    r.put("/settings/whatsapp", requireOwner, h(async (req, res) => {
        const next = await settings.saveWhatsApp(req.body, req.user!.email ?? req.user!.sub);
        await whatsapp.apply(next);   // this server applies it right away
        res.json(await whatsappView());
    }));

    // ── Telegram bot ──
    if (telegram) {
        const telegramView = async () => {
            const runtime = await liveStatus(telegram.manager.status(), controls?.telegram);
            return {
                settings: await settings.telegramView(),
                runtime: { hostedHere: runtime.hosted, running: runtime.running, state: runtime.state },
            };
        };
        r.get("/settings/telegram", requireOwner, h(async (_req, res) => res.json(await telegramView())));
        // { enabled?, botToken? } — a new token is checked with Telegram first.
        r.put("/settings/telegram", requireOwner, h(async (req, res) => {
            const next = await settings.saveTelegram(req.body, req.user!.email ?? req.user!.sub, telegram.verify);
            await telegram.manager.apply(next);
            res.json(await telegramView());
        }));
    }

    if (prices) mountPrices(r, prices);
    if (auto) mountAutoMode(r, auto);

    return r;
}

function mountPrices(r: Router, book: PriceBook): void {
    const by = (req: Request) => req.user!.email ?? req.user!.sub;
    const id = (req: Request) => {
        const n = Number(req.params.id);
        if (!Number.isInteger(n) || n <= 0) throw Object.assign(new Error("Bad id"), { status: 400 });
        return n;
    };

    r.get("/prices", requireOwner, h(async (_req, res) => {
        const [scheduled, pending, used] = await Promise.all([book.repo.scheduled(), book.repo.pending(), book.repo.modelsInUse()]);
        res.json({
            current: book.current(),
            scheduled,
            pending,
            // Models used in the last 60 days; "priced: false" ones are charged at the fallback price.
            inUse: used.map((m) => ({ ...m, priced: !!book.get(m.model), id: normalizeModelId(m.model) })),
            lastSync: book.lastSync,
            settings: {
                autoApplyPct: Number(process.env.PRICE_AUTO_APPLY_PCT ?? 20),
                syncEnabled: process.env.PRICE_SYNC !== "false",
                flagPct: RECONCILE_FLAG_PCT,
                // Only whether a key is set, never the key.
                billCheck: { anthropic: !!process.env.ANTHROPIC_ADMIN_KEY, openai: !!process.env.OPENAI_ADMIN_KEY },
            },
        });
    }));

    r.get("/prices/history/:model", requireOwner, h(async (req, res) =>
        res.json({ history: await book.repo.history(normalizeModelId(String(req.params.model))) })));

    // { model, input, output, cacheRead, cacheWrite, effectiveFrom?, note? } — US dollars per million tokens.
    r.post("/prices", requireOwner, h(async (req, res) => res.json({ price: await book.setPrice(req.body ?? {}, by(req)) })));

    r.post("/prices/:id/approve", requireOwner, h(async (req, res) => res.json({ price: await book.decide(id(req), true, by(req)) })));
    r.post("/prices/:id/reject", requireOwner, h(async (req, res) => res.json({ price: await book.decide(id(req), false, by(req)) })));

    r.post("/prices/sync", requireOwner, h(async (_req, res) => res.json({ report: await book.sync() })));

    r.get("/reconciliations", requireOwner, h(async (req, res) => {
        const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
        const rows = await book.repo.reconciliations(days);
        res.json({ rows: rows.map((x) => ({ ...x, flagged: isFlagged(x.billedUsd, x.recordedUsd, x.diffPct) })), last: book.lastReconcile });
    }));
    r.post("/reconciliations/run", requireOwner, h(async (_req, res) => res.json({ report: await book.reconcile() })));
}

function mountAutoMode(r: Router, auto: AutoRouter): void {
    const view = async () => {
        const models = auto.models();
        return {
            config: await auto.config(),
            defaults: defaultConfig(models),
            tiers: TIERS.map((id) => ({ id, ...TIER_INFO[id] })),
            tasks: TASKS,
            biases: BIASES,
            models: models.map((m) => ({ ...m, priceTier: priceTier(m.model) })),
            imagesAvailable: !!process.env.OPENAI_API_KEY && process.env.IMAGES_ENABLED !== "false",
            // Last 14 days: per task and route, how often users asked the strongest model again.
            learning: await auto.stats(14),
        };
    };
    r.get("/auto-mode", requireOwner, h(async (_req, res) => res.json(await view())));
    // { enabled, classifier, routes: { basic: [{provider, model}], … }, images }
    r.put("/auto-mode", requireOwner, h(async (req, res) => {
        await auto.save(req.body ?? {}, req.user!.email ?? req.user!.sub);
        res.json(await view());
    }));
    // "Try a message": how Auto mode would route it, without answering (one router call, billed to the owner).
    r.post("/auto-mode/test", requireOwner, h(async (req, res) => {
        const text = String(req.body?.text ?? "").slice(0, 8000);
        if (!text.trim()) return res.status(400).json({ message: "Type a message to try" });
        const d = await auto.route({ type: "message", role: "user", content: [{ type: "input_text", text }] }, {
            userId: req.user!.sub, sessionId: `auto-test-${req.user!.sub}`, dryRun: true,
        });
        res.json({ tier: d.tier, task: d.task, difficulty: d.difficulty, reason: d.reason, by: d.by, webSearch: d.webSearch, specialist: d.specialist, models: d.candidates.map((c) => ({ provider: c.provider, model: c.model })), ms: d.ms });
    }));
}

// This process's view, or — when the channel runs elsewhere — its snapshot.
async function liveStatus<T extends { hosted: boolean; running: boolean; state: string }>(local: T, control?: ChannelControl): Promise<T & { botNumber?: string }> {
    if (local.running || !control) return local;
    const snap = await control.status().catch(() => null);
    return snap ? { ...local, running: true, state: snap.state, botNumber: snap.botNumber } : local;
}
