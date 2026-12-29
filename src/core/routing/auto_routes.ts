import { priceOf } from "../../service/usage_pricing";
import { BIASES, Bias, TASKS, Task } from "./classifier";

// Auto mode's routes: which of the app's own models answers each kind of
// request. Each route is a list — the first model is used, the next ones
// take over when it fails (provider down, rate limit, …).
export type RouteTier = "basic" | "standard" | "advanced" | "research" | "vision";
export const TIERS: RouteTier[] = ["basic", "standard", "advanced", "research", "vision"];
export type RouteTarget = { provider: string; model: string };

// A task-specific route (Arch-Router's policies): e.g. coding questions of
// standard or advanced difficulty go to the best coding model.
export type Specialist = { task: Task; tiers: ("standard" | "advanced")[]; models: RouteTarget[] };

export type AutoModeConfig = {
    enabled: boolean;
    // The cheap model that reads each message and picks its route (null: the first basic model).
    classifier: RouteTarget | null;
    routes: Record<RouteTier, RouteTarget[]>;
    // generate_image tool in Auto mode (needs OPENAI_API_KEY).
    images: boolean;
    // Where difficulty thresholds sit: save more, or favour quality.
    bias: Bias;
    specialists: Specialist[];
    // Raise a task's minimum route when users often ask the strongest model again.
    learn: boolean;
};

// A model the app can route to, with what it can do.
export type AvailableModel = RouteTarget & { outputPrice: number | null; vision: boolean; webSearch: boolean };

export const TIER_INFO: Record<RouteTier, { label: string; description: string }> = {
    basic: { label: "Basic", description: "Greetings, short answers, simple rewrites and everyday questions" },
    standard: { label: "Standard", description: "Writing, explanations, code, documents and most work" },
    advanced: { label: "Advanced", description: "Hard reasoning, long analysis, tricky code and planning" },
    research: { label: "Research", description: "Questions about recent or live information; the model searches the web" },
    vision: { label: "Images in", description: "Messages with an attached picture or screenshot" },
};

// Providers whose models read images and have their own web search.
const VISION_PROVIDERS = new Set(["anthropic", "openai", "gemini"]);
const WEB_SEARCH_PROVIDERS = new Set(["anthropic", "openai"]);

export function describeModels(platform: Map<string, { getModels?(): string[]; getModel(): string }>): AvailableModel[] {
    const out: AvailableModel[] = [];
    for (const [provider, llm] of platform) {
        // Local models (Ollama, Gemma) aren't routed to: they're for privacy, not cost.
        if (provider === "ollama" || provider === "gemma") continue;
        for (const model of llm.getModels?.() ?? [llm.getModel()]) {
            out.push({
                provider, model,
                outputPrice: priceOf(model)?.output ?? null,
                vision: VISION_PROVIDERS.has(provider),
                webSearch: WEB_SEARCH_PROVIDERS.has(provider),
            });
        }
    }
    return out;
}

// Up to `n` models, best first, preferring a different provider for each fallback.
function pick(models: AvailableModel[], score: (m: AvailableModel) => number, n = 3): RouteTarget[] {
    const ranked = [...models].sort((a, b) => score(a) - score(b));
    const chosen: AvailableModel[] = [];
    for (const m of ranked) if (chosen.length < n && !chosen.some((c) => c.provider === m.provider)) chosen.push(m);
    for (const m of ranked) if (chosen.length < n && !chosen.includes(m)) chosen.push(m);
    return chosen.map(({ provider, model }) => ({ provider, model }));
}

// Sensible routes from whatever models the server has, by price:
// basic = the cheapest, standard ≈ $10–15 per million output tokens,
// advanced = the strongest under the premium-of-premium tier.
export function defaultConfig(models: AvailableModel[]): AutoModeConfig {
    const price = (m: AvailableModel) => m.outputPrice ?? 15;   // unpriced: treat as standard
    const near = (target: number) => (m: AvailableModel) => Math.abs(Math.log((price(m) || 0.01) / target));
    const strongest = (m: AvailableModel) => (price(m) > 30 ? 1 : 0) * 1000 - price(m);   // the dearest, but not ultra-premium
    const searchable = models.filter((m) => m.webSearch);
    const seeing = models.filter((m) => m.vision);
    return {
        enabled: models.length > 0,
        classifier: null,
        routes: {
            basic: pick(models, price),
            standard: pick(models, near(12)),
            advanced: pick(models, strongest),
            research: searchable.length ? pick(searchable, strongest) : pick(models, strongest),
            vision: seeing.length ? pick(seeing, near(12)) : [],
        },
        images: true,
        bias: "balanced",
        specialists: [],
        learn: true,
    };
}

// Keeps only models the server still offers; an emptied route gets its default back.
export function sanitize(raw: unknown, models: AvailableModel[]): AutoModeConfig {
    const defaults = defaultConfig(models);
    const has = (t: any): t is RouteTarget =>
        !!t && typeof t.provider === "string" && typeof t.model === "string" && models.some((m) => m.provider === t.provider && m.model === t.model);
    const r = (raw ?? {}) as Partial<AutoModeConfig>;
    const routes = {} as Record<RouteTier, RouteTarget[]>;
    for (const tier of TIERS) {
        const list = Array.isArray(r.routes?.[tier]) ? r.routes![tier].filter(has).slice(0, 4) : [];
        routes[tier] = list.length ? list.map(({ provider, model }) => ({ provider, model })) : defaults.routes[tier];
    }
    const specialists: Specialist[] = (Array.isArray(r.specialists) ? r.specialists : [])
        .filter((s: any) => (TASKS as readonly string[]).includes(s?.task) && Array.isArray(s?.models))
        .map((s: any) => ({
            task: s.task as Task,
            tiers: (Array.isArray(s.tiers) ? s.tiers : []).filter((t: unknown) => t === "standard" || t === "advanced"),
            models: s.models.filter(has).slice(0, 4).map(({ provider, model }: RouteTarget) => ({ provider, model })),
        }))
        .filter((s) => s.tiers.length && s.models.length)
        .slice(0, 12);
    return {
        enabled: typeof r.enabled === "boolean" ? r.enabled && models.length > 0 : defaults.enabled,
        classifier: has(r.classifier) ? { provider: r.classifier.provider, model: r.classifier.model } : null,
        routes,
        images: typeof r.images === "boolean" ? r.images : defaults.images,
        bias: BIASES.includes(r.bias as Bias) ? (r.bias as Bias) : defaults.bias,
        specialists,
        learn: typeof r.learn === "boolean" ? r.learn : defaults.learn,
    };
}

// Checks an owner's edit before it's saved (unknown models are an error, not silently dropped).
export function validateConfig(raw: any, models: AvailableModel[]): AutoModeConfig {
    const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 });
    const known = (t: any) => models.some((m) => m.provider === t?.provider && m.model === t?.model);
    if (raw?.classifier && !known(raw.classifier)) throw bad(`The classifier model ${raw.classifier?.provider}/${raw.classifier?.model} isn't available`);
    for (const tier of TIERS) {
        const list = raw?.routes?.[tier];
        if (list === undefined) continue;
        if (!Array.isArray(list)) throw bad(`routes.${tier} must be a list of models`);
        if (list.length > 4) throw bad(`At most 4 models per route (${tier})`);
        for (const t of list) if (!known(t)) throw bad(`${t?.provider}/${t?.model} isn't available (${tier})`);
        if (tier === "vision" && list.some((t: RouteTarget) => !models.find((m) => m.provider === t.provider && m.model === t.model)?.vision)) {
            throw bad("Every model on the images-in route must be able to read images");
        }
    }
    if (raw?.bias !== undefined && !BIASES.includes(raw.bias)) throw bad(`bias must be one of ${BIASES.join(", ")}`);
    for (const s of Array.isArray(raw?.specialists) ? raw.specialists : []) {
        if (!(TASKS as readonly string[]).includes(s?.task)) throw bad(`Unknown task "${s?.task}"`);
        if (!Array.isArray(s?.tiers) || !s.tiers.length || s.tiers.some((t: unknown) => t !== "standard" && t !== "advanced")) throw bad(`Pick standard and/or advanced for the ${s.task} route`);
        if (!Array.isArray(s?.models) || !s.models.length) throw bad(`Add a model to the ${s.task} route`);
        for (const t of s.models) if (!known(t)) throw bad(`${t?.provider}/${t?.model} isn't available (${s.task})`);
    }
    return sanitize(raw, models);
}
