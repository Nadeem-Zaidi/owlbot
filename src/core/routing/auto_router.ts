import { ILLM } from "../../interfaces/illm";
import { SettingsRepository } from "../../repository/settings_repository";
import { AutoRouteRepository, RouteStat } from "../../repository/auto_route_repository";
import { logger, metrics } from "../../infra/observability";
import { AutoModeConfig, AvailableModel, RouteTarget, RouteTier, TIERS, describeModels, sanitize, validateConfig } from "./auto_routes";
import {
    CLASSIFIER_SYSTEM, Difficulty, MessageFacts, Signals, Task, adjust, classifierPrompt, factsOf, parseClassification, ruleFor, tierFor,
} from "./classifier";

export const AUTO_PROVIDER = "auto";
const SETTINGS_KEY = "auto_mode";
const CONFIG_TTL_MS = 30_000;                 // other servers see an edit within this
const CLASSIFIER_TIMEOUT_MS = Number(process.env.AUTO_CLASSIFIER_TIMEOUT_MS ?? 4000);
const MEMORY_MS = 30 * 60_000;                // how long a chat's last route is remembered
const MEMORY_MAX = 5000;
const LEARN_TTL_MS = 10 * 60_000;

export type Candidate = { llm: ILLM; provider: string; model: string };

export type AutoDecision = {
    tier: RouteTier;
    task: Task;
    difficulty: Difficulty;
    reason: string;
    by: Signals["by"] | "forced";
    candidates: Candidate[];       // first answers; the rest take over on failure
    webSearch: boolean;
    images: boolean;
    specialist: boolean;           // a task route (e.g. coding) was used
    ms: number;                    // time spent deciding
};

export type RouteContext = {
    userId: string;
    sessionId: string;
    // A route the user asked for ("Ask the strongest model" → advanced).
    forced?: RouteTier | null;
    // Word/Excel tools are on for this message.
    docsPack?: boolean;
    // Decide without logging or remembering (the owner's "Try a message").
    dryRun?: boolean;
};

type Deps = {
    platform: Map<string, ILLM>;
    settings: SettingsRepository;
    // Decisions and "asked the strongest model again" (learning); optional in tests.
    log?: AutoRouteRepository;
    // Image generation is set up on this server (OPENAI_API_KEY).
    imagesAvailable?: boolean;
};

// Lower bound of the Wilson interval (z = 1.28, ~90%): the escalation rate
// we're fairly sure of, so a handful of retries don't move the routes.
export function wilsonLow(hits: number, total: number, z = 1.28): number {
    if (!total) return 0;
    const p = hits / total;
    const d = 1 + (z * z) / total;
    return Math.max(0, (p + (z * z) / (2 * total) - z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / d);
}

// Tasks whose answers users often re-ask on the strongest model get a higher
// minimum difficulty: basic answers re-asked ≥ ~10% → at least standard,
// standard answers re-asked ≥ ~15% → advanced. Needs 15+ answers.
export function learnedFloors(stats: RouteStat[]): Map<Task, Difficulty> {
    const floors = new Map<Task, Difficulty>();
    for (const s of stats) {
        if (s.total < 15) continue;
        const low = wilsonLow(s.escalated, s.total);
        const floor: Difficulty | null = s.tier === "basic" && low >= 0.10 ? 3 : s.tier === "standard" && low >= 0.15 ? 4 : null;
        if (floor && floor > (floors.get(s.task as Task) ?? 0)) floors.set(s.task as Task, floor);
    }
    return floors;
}

// Picks the model for each Auto mode message:
//  1. free rules for clear cases (greetings, "draw…", "search the web…", live questions),
//  2. otherwise one small call to a cheap model: difficulty 1–5, task, needs web, confidence,
//  3. adjusted by facts (files, length, code, tools), explicit intent ("think hard"),
//     uncertainty (rounds up), follow-ups and what was learned from re-asks,
//  4. difficulty → route by the owner's dial, a task route if one matches,
//  5. only models that can see a picture when there is one.
// Only the app's own models are used, never a user's key.
export class AutoRouter {
    private cached: { at: number; config: AutoModeConfig } | null = null;
    private last = new Map<string, { tier: RouteTier; text: string; at: number }>();
    private learned: { at: number; floors: Map<Task, Difficulty> } | null = null;

    constructor(private deps: Deps) {}

    models(): AvailableModel[] {
        return describeModels(this.deps.platform);
    }

    async config(): Promise<AutoModeConfig> {
        if (this.cached && Date.now() - this.cached.at < CONFIG_TTL_MS) return this.cached.config;
        const stored = await this.deps.settings.get<AutoModeConfig>(SETTINGS_KEY).catch(() => null);
        const config = sanitize(stored?.value, this.models());
        if (!this.deps.imagesAvailable) config.images = false;
        this.cached = { at: Date.now(), config };
        return config;
    }

    async save(raw: unknown, by: string): Promise<AutoModeConfig> {
        const config = validateConfig(raw, this.models());
        await this.deps.settings.set(SETTINGS_KEY, config, by);
        this.cached = null;
        return this.config();
    }

    async enabled(): Promise<boolean> {
        return (await this.config()).enabled;
    }

    // How often each task × route was re-asked on the strongest model (admin page).
    async stats(days = 14): Promise<{ stats: RouteStat[]; floors: Record<string, number> }> {
        const stats = (await this.deps.log?.stats(days).catch(() => [])) ?? [];
        return { stats, floors: Object.fromEntries(learnedFloors(stats)) };
    }

    private async floors(config: AutoModeConfig): Promise<Map<Task, Difficulty>> {
        if (!config.learn || !this.deps.log) return new Map();
        if (this.learned && Date.now() - this.learned.at < LEARN_TTL_MS) return this.learned.floors;
        const floors = learnedFloors(await this.deps.log.stats(14).catch(() => []));
        this.learned = { at: Date.now(), floors };
        return floors;
    }

    // The route's models that this server still has, ready to call.
    private resolve(targets: RouteTarget[]): Candidate[] {
        const out: Candidate[] = [];
        for (const t of targets) {
            const llm = this.deps.platform.get(t.provider);
            if (llm && (llm.getModels?.() ?? [llm.getModel()]).includes(t.model)) out.push({ llm, provider: t.provider, model: t.model });
        }
        return out;
    }

    // A route's models, falling back to standard (then any route) if it has none left.
    private candidatesFor(config: AutoModeConfig, tier: RouteTier): { tier: RouteTier; candidates: Candidate[] } {
        for (const t of [tier, "standard" as const, ...TIERS]) {
            const c = this.resolve(config.routes[t] ?? []);
            if (c.length) return { tier: t, candidates: c };
        }
        throw Object.assign(new Error("Auto mode has no models to use. Pick a model in the model menu."), { status: 409 });
    }

    // The model a chat in Auto mode uses outside a turn ("Compact now", background summaries).
    async standardTarget(): Promise<Candidate> {
        return this.candidatesFor(await this.config(), "standard").candidates[0];
    }

    async route(input: unknown, ctx: RouteContext): Promise<AutoDecision> {
        const started = Date.now();
        const config = await this.config();
        const facts = factsOf(input);
        const previous = this.previous(ctx.sessionId);

        let signals: Signals;
        let tier: RouteTier;
        let difficulty: Difficulty;
        const notes: string[] = [];
        if (ctx.forced) {
            signals = { difficulty: ctx.forced === "basic" ? 1 : ctx.forced === "standard" ? 3 : 5, task: "other", web: ctx.forced === "research", image: false, confidence: 1, by: "rule", reason: "chosen by you" };
            difficulty = signals.difficulty;
            tier = ctx.forced;
            // The previous automatic answer wasn't good enough: that's what Auto mode learns from.
            if (!ctx.dryRun && ctx.forced === "advanced") void this.deps.log?.markEscalated(ctx.userId, ctx.sessionId).catch(() => {});
        } else {
            signals = ruleFor(facts)
                // "What's in this picture?" — nothing for the classifier to weigh.
                ?? (facts.hasImage && facts.text.length < 200 ? { difficulty: 3, task: "analysis", web: false, image: false, confidence: 1, by: "rule", reason: "has an image" } : null)
                ?? (await this.classify(config, facts, ctx, previous));
            const adjusted = adjust(signals, facts, {
                bias: config.bias, docsPack: ctx.docsPack, followUpOf: previous?.tier, learnedFloor: (await this.floors(config)).get(signals.task),
            });
            difficulty = adjusted.difficulty;
            notes.push(...adjusted.notes);
            tier = signals.web ? "research" : facts.hasImage && facts.text.length < 200 && difficulty <= 3 ? "vision" : tierFor(difficulty, config.bias);
        }

        // A task route (e.g. coding → the best coding model) for standard/advanced work.
        const specialist = (tier === "standard" || tier === "advanced") && !ctx.forced
            ? config.specialists.find((s) => s.task === signals.task && s.tiers.includes(tier as "standard" | "advanced"))
            : undefined;
        let { tier: used, candidates } = specialist && this.resolve(specialist.models).length
            ? { tier, candidates: this.resolve(specialist.models) }
            : this.candidatesFor(config, tier);

        // A picture (or PDF) can only go to a model that sees it: the route's
        // models that can, else the images-in route.
        if (facts.hasImage) {
            const sees = new Set(this.models().filter((m) => m.vision).map((m) => `${m.provider}/${m.model}`));
            const seeing = candidates.filter((c) => sees.has(`${c.provider}/${c.model}`));
            if (seeing.length) candidates = seeing;
            else {
                ({ tier: used, candidates } = this.candidatesFor(config, "vision"));
                notes.push("has an image");
            }
        }

        const by: AutoDecision["by"] = ctx.forced ? "forced" : signals.by;
        const decision: AutoDecision = {
            tier: used,
            task: signals.task,
            difficulty,
            reason: [signals.reason, ...notes].filter(Boolean).join("; "),
            by,
            candidates,
            webSearch: used === "research",
            // On every Auto turn, so "make it blue" after a picture still works; it only costs when used.
            images: config.images,
            specialist: !!specialist,
            ms: Date.now() - started,
        };
        if (!ctx.dryRun) {
            this.remember(ctx.sessionId, used, facts.text);
            void this.deps.log?.log({
                userId: ctx.userId, sessionId: ctx.sessionId, task: signals.task, difficulty, tier: used,
                provider: candidates[0]?.provider ?? null, model: candidates[0]?.model ?? null, decidedBy: by,
            }).catch((err) => logger.warn({ err: String(err?.message ?? err) }, "auto route log failed"));
            metrics.autoRoutes?.inc({ tier: used, by });
            logger.info({ sessionId: ctx.sessionId, tier: used, task: signals.task, difficulty, by, model: candidates[0]?.model, ms: decision.ms }, "auto route");
        }
        return decision;
    }

    private async classify(config: AutoModeConfig, facts: MessageFacts, ctx: RouteContext, previous?: { tier: RouteTier; text: string }): Promise<Signals> {
        // Unknown: a standard request, so nothing hard lands on a weak model.
        const fallback = (reason: string): Signals => ({ difficulty: 3, task: "other", web: false, image: false, confidence: 0, by: "fallback", reason });
        const target = config.classifier ? this.resolve([config.classifier])[0] : this.resolve(config.routes.basic)[0];
        if (!target?.llm.summarize) return fallback("no classifier model");
        let timer: NodeJS.Timeout | undefined;
        try {
            const res = await Promise.race([
                target.llm.summarize(CLASSIFIER_SYSTEM, classifierPrompt(facts, previous), { userId: ctx.userId, sessionId: ctx.dryRun ? null : ctx.sessionId, kind: "routing" }, { model: target.model, maxTokens: 1024 }),
                new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), CLASSIFIER_TIMEOUT_MS); }),
            ]);
            const parsed = parseClassification(res.text);
            if (!parsed) return fallback("classifier gave no answer");
            const reason = parsed.web ? "needs current information" : parsed.image ? "asks for an image" : `${parsed.task}, difficulty ${parsed.difficulty}/5`;
            return { ...parsed, by: "model", reason };
        } catch (err: any) {
            // Over the plan's credits: the turn itself is stopped right after with the real message.
            if (err?.status !== 402) logger.warn({ sessionId: ctx.sessionId, err: String(err?.message ?? err) }, "auto classifier failed");
            return fallback(err?.message === "timeout" ? "classifier was slow" : "classifier failed");
        } finally {
            clearTimeout(timer);
        }
    }

    private previous(sessionId: string): { tier: RouteTier; text: string } | undefined {
        const hit = this.last.get(sessionId);
        return hit && Date.now() - hit.at < MEMORY_MS ? { tier: hit.tier, text: hit.text } : undefined;
    }

    private remember(sessionId: string, tier: RouteTier, text: string): void {
        this.last.delete(sessionId);
        this.last.set(sessionId, { tier, text: text.slice(0, 300), at: Date.now() });
        while (this.last.size > MEMORY_MAX) this.last.delete(this.last.keys().next().value!);
    }
}

export const isTier = (v: unknown): v is RouteTier => typeof v === "string" && (TIERS as string[]).includes(v);
