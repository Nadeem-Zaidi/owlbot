// Auto mode: default routes from the server's models, the free rules, the
// classifier (and its fallbacks), images in, forced routes, moving to the
// next model on failure, the runtime wiring, and image generation billing.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, describeModels, sanitize, validateConfig } from "../../src/core/routing/auto_routes";
import { adjust, factsOf, intentOf, parseClassification, ruleFor, tierFor } from "../../src/core/routing/classifier";
import { AutoRouter, learnedFloors, wilsonLow } from "../../src/core/routing/auto_router";
import { FallbackLLM } from "../../src/core/routing/fallback_llm";
import { AgentRuntime } from "../../src/core/runtime/agent_runtime";
import { ImageService } from "../../src/core/images/image_service";
import { webSearchToolType } from "../../src/llms/anthropic_provider";
import { SEED_PRICES, setPriceLookup } from "../../src/service/usage_pricing";

// DeepSeek's prices, as the owner (or the daily price sync) would add them.
before(() => setPriceLookup((id) => ({
    ...SEED_PRICES,
    "deepseek-flash": { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
    "deepseek-v4-pro": { input: 0.55, output: 2.2, cacheRead: 0.14, cacheWrite: 0.55 },
} as Record<string, any>)[id]));
after(() => setPriceLookup(null));

type Call = { messages: any[]; model?: string; run?: any };

function fakeLLM(provider: string, models: string[], opts: { classify?: string | (() => Promise<string>); stream?: (model: string) => any[] } = {}) {
    const calls: Call[] = [];
    const summaries: any[] = [];
    return {
        calls, summaries,
        getProvider: () => provider,
        getModel: () => models[0],
        getModels: () => models,
        supportsTools: () => true,
        chat: async () => ({}) as any,
        summarizeChat: async () => "",
        async summarize(system: string, text: string, ctx: any, o: any) {
            summaries.push({ system, text, ctx, o });
            const c = opts.classify;
            return { text: typeof c === "function" ? await c() : c ?? '{"level":"standard","web":false,"image":false}' };
        },
        async *chatStream(messages: any[], _u: string, _s: string, _k: string, _sig: AbortSignal, model?: string, run?: any) {
            calls.push({ messages, model, run });
            for (const c of opts.stream?.(model!) ?? [{ type: "message", role: "assistant", content: [{ type: "text", text: `hi from ${model}` }] }, { isDone: true }]) yield c;
        },
    } as any;
}

function memorySettings(value?: unknown) {
    let stored = value === undefined ? null : { value, updated_at: new Date(), updated_by: null };
    return {
        get: async () => stored,
        set: async (_k: string, v: unknown) => { stored = { value: v, updated_at: new Date(), updated_by: null }; },
        setIfMissing: async () => {},
    } as any;
}

const text = (t: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text: t }] });

function setup(classify?: string | (() => Promise<string>)) {
    const deepseek = fakeLLM("deepseek", ["deepseek-flash", "deepseek-v4-pro"], { classify });
    const anthropic = fakeLLM("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5"]);
    const platform = new Map<string, any>([["deepseek", deepseek], ["anthropic", anthropic]]);
    const router = new AutoRouter({ platform, settings: memorySettings(), imagesAvailable: true });
    return { deepseek, anthropic, platform, router };
}

async function collect(gen: AsyncGenerator<any>) {
    const out: any[] = [];
    for await (const c of gen) out.push(c);
    return out;
}

describe("auto mode routes", () => {
    it("builds sensible defaults from the server's models and prices", () => {
        const { platform } = setup();
        const models = describeModels(platform);
        const c = defaultConfig(models);
        assert.equal(c.enabled, true);
        assert.deepEqual(c.routes.basic[0], { provider: "deepseek", model: "deepseek-flash" });
        assert.equal(c.routes.standard[0].model, "claude-sonnet-5-5");
        assert.equal(c.routes.advanced[0].model, "claude-opus-5-5");
        assert.ok(c.routes.research.every((t) => t.provider === "anthropic"), "web search only where the provider has it");
        assert.ok(c.routes.vision.every((t) => t.provider !== "deepseek"), "images only to models that see");
        // Fallbacks prefer another provider.
        assert.notEqual(c.routes.basic[1].provider, c.routes.basic[0].provider);
    });

    it("drops models the server no longer has and rejects unknown ones on save", () => {
        const { platform } = setup();
        const models = describeModels(platform);
        const s = sanitize({ routes: { basic: [{ provider: "gone", model: "x" }] } }, models);
        assert.deepEqual(s.routes.basic, defaultConfig(models).routes.basic);
        assert.throws(() => validateConfig({ routes: { basic: [{ provider: "gone", model: "x" }] } }, models), /isn't available/);
        assert.throws(() => validateConfig({ routes: { vision: [{ provider: "deepseek", model: "deepseek-flash" }] } }, models), /read images/);
    });
});

describe("auto mode decisions", () => {
    it("answers greetings, image requests and web searches by rule (no model call)", async () => {
        const { router, deepseek } = setup();
        assert.equal((await router.route(text("thanks!"), { userId: "u", sessionId: "s" })).tier, "basic");
        const img = await router.route(text("Can you draw a logo for my bakery?"), { userId: "u", sessionId: "s" });
        assert.equal(img.tier, "standard");
        assert.equal(img.images, true);
        const web = await router.route(text("search the web for gluon facts"), { userId: "u", sessionId: "s" });
        assert.equal(web.tier, "research");
        assert.equal(web.webSearch, true);
        assert.equal(deepseek.summaries.length, 0);
        assert.equal(ruleFor(factsOf(text("explain quicksort"))), null);
    });

    it("uses the classifier and records it as routing usage", async () => {
        const { router, deepseek } = setup('```json\n{"level":"advanced","web":false,"image":false}\n```');
        const d = await router.route(text("Design a sharded database schema for a global payments system with strict consistency"), { userId: "u1", sessionId: "s1" });
        assert.equal(d.tier, "advanced");
        assert.equal(d.candidates[0].model, "claude-opus-5-5");
        assert.deepEqual(deepseek.summaries[0].ctx, { userId: "u1", sessionId: "s1", kind: "routing" });
        assert.equal(deepseek.summaries[0].o.model, "deepseek-flash");
        // The next message knows how the previous one was routed.
        await router.route(text("and with two regions?"), { userId: "u1", sessionId: "s1" });
        assert.match(deepseek.summaries[1].text, /Previous message in this chat \(routed to advanced\): """Design a sharded/);
    });

    it("needs current information → research with web search", async () => {
        const { router } = setup('{"level":"basic","web":true,"image":false}');
        const d = await router.route(text("What did the central bank announce about rates?"), { userId: "u", sessionId: "s" });
        assert.equal(d.tier, "research");
        assert.equal(d.webSearch, true);
    });

    it("falls back to standard when the classifier fails, is unclear or slow", async () => {
        for (const classify of ["no idea", async () => { throw new Error("boom"); }]) {
            const { router } = setup(classify as any);
            const d = await router.route(text("Write a short poem about rain please"), { userId: "u", sessionId: "s" });
            assert.equal(d.tier, "standard");
            assert.equal(d.by, "fallback");
        }
    });

    it("never sends long inputs or attached files to the basic route", async () => {
        const { router } = setup('{"level":"basic","web":false,"image":false}');
        const d = await router.route({ type: "message", role: "user", content: [{ type: "input_text", text: "summarize" }, { type: "input_file", file_id: "f", fileName: "notes.docx" }] }, { userId: "u", sessionId: "s" });
        assert.equal(d.tier, "standard");
    });

    it("sends pictures and PDFs only to models that can see them", async () => {
        const { router } = setup('{"level":"basic","web":false,"image":false}');
        const d = await router.route({ type: "message", role: "user", content: [{ type: "input_text", text: "what is this?" }, { type: "input_base64_image", source: { type: "base64", media_type: "image/png", data: "x" } }] }, { userId: "u", sessionId: "s" });
        assert.equal(d.tier, "vision");
        assert.ok(d.candidates.every((c) => c.provider === "anthropic"));
        const long = "Please go through this scan carefully and tell me what each section says, point by point, and what I should do next about it. ".repeat(3);
        const pdf = await router.route({ type: "message", role: "user", content: [{ type: "input_text", text: long }, { type: "input_file", file_id: "f", fileName: "scan.pdf", fileExtension: "pdf" }] }, { userId: "u", sessionId: "s" });
        assert.ok(pdf.candidates.every((c) => c.provider === "anthropic"));
    });

    it("a forced route skips the classifier", async () => {
        const { router, deepseek } = setup();
        const d = await router.route(text("hello"), { userId: "u", sessionId: "s", forced: "advanced" });
        assert.equal(d.tier, "advanced");
        assert.equal(d.by, "forced");
        assert.equal(deepseek.summaries.length, 0);
    });

    it("reads the classifier's JSON even with extra words", () => {
        assert.deepEqual(parseClassification('Sure: {"difficulty":4,"task":"coding","web":false,"image":false,"confidence":0.9}'),
            { difficulty: 4, task: "coding", web: false, image: false, confidence: 0.9 });
        // The older shape still works; nonsense doesn't.
        assert.equal(parseClassification('{"level":"Standard","web":false}')?.difficulty, 3);
        assert.equal(parseClassification('{"level":"expert"}'), null);
        assert.equal(parseClassification('{"difficulty":9,"task":"poetry"}')?.difficulty, 5);
        assert.equal(parseClassification('{"difficulty":9,"task":"poetry"}')?.task, "other");
    });
});

describe("moving to the next model", () => {
    const decision = (candidates: any[]) => ({ tier: "standard" as const, reason: "x", by: "model" as const, candidates, webSearch: false, images: false, ms: 1 });

    it("a model failing before it writes anything hands over to the next", async () => {
        const failing = fakeLLM("deepseek", ["deepseek-flash"], { stream: () => [{ type: "usage", usage: {} }, { type: "error", code: "server", message: "down" }] });
        const backup = fakeLLM("anthropic", ["claude-sonnet-5-5"]);
        const llm = new FallbackLLM(decision([{ llm: failing, provider: "deepseek", model: "deepseek-flash" }, { llm: backup, provider: "anthropic", model: "claude-sonnet-5-5" }]), () => ({}));
        const out = await collect(llm.chatStream([text("hi")] as any, "u", "s", "", new AbortController().signal));
        const routes = out.filter((c) => c.type === "auto_route");
        assert.equal(routes.length, 2);
        assert.deepEqual(routes[1].fallback, { from: "deepseek-flash", code: "server" });
        assert.ok(!out.some((c) => c.type === "error"), "the failure isn't shown");
        assert.equal(backup.calls[0].messages.length, 0, "the saved message isn't sent twice");
        assert.ok(out.some((c) => c.content?.[0]?.text === "hi from claude-sonnet-5-5"));
    });

    it("doesn't switch after output was shown, or for errors another model can't fix", async () => {
        for (const stream of [
            () => [{ type: "message", role: "assistant", content: [{ type: "text", text: "partial" }] }, { type: "error", code: "server" }],
            () => [{ type: "error", code: "quota_exceeded", message: "over" }],
        ]) {
            const first = fakeLLM("deepseek", ["deepseek-flash"], { stream });
            const second = fakeLLM("anthropic", ["claude-sonnet-5-5"]);
            const llm = new FallbackLLM(decision([{ llm: first, provider: "deepseek", model: "deepseek-flash" }, { llm: second, provider: "anthropic", model: "claude-sonnet-5-5" }]), () => ({}));
            const out = await collect(llm.chatStream([text("hi")] as any, "u", "s", "", new AbortController().signal));
            assert.ok(out.some((c) => c.type === "error"));
            assert.equal(second.calls.length, 0);
        }
    });
});

describe("runtime", () => {
    it("routes an Auto mode chat turn and gives each model its own run", async () => {
        const { platform, router, anthropic } = setup();
        const runtime = new AgentRuntime({
            messageService: { isSessionValid: async () => true } as any,
            providers: platform as any, defaultProvider: "deepseek" as any, router,
        });
        const prepared: any = await runtime.prepare({ channel: "web", userId: "u", sessionId: "s", input: text("search the web for today's gluon news") as any, provider: "auto", model: "auto", strictModel: true });
        assert.equal(prepared.target.kind, "chat");
        assert.equal(prepared.target.model, "claude-opus-5-5");
        const out = await collect(prepared.stream(new AbortController().signal));
        assert.equal(out[0].type, "auto_route");
        assert.equal(anthropic.calls[0].run.webSearch, true);
        assert.ok(anthropic.calls[0].run.toolPacks.includes("images"));
        assert.match(anthropic.calls[0].run.systemPrompt, /claude-opus-5-5/);
    });

    it("Auto mode turned off: a web request gets a clear error", async () => {
        const { platform } = setup();
        const router = new AutoRouter({ platform, settings: memorySettings({ enabled: false }) });
        const runtime = new AgentRuntime({ messageService: { isSessionValid: async () => true } as any, providers: platform as any, defaultProvider: "deepseek" as any, router });
        await assert.rejects(runtime.prepare({ channel: "web", userId: "u", sessionId: "s", input: text("hi") as any, provider: "auto", strictModel: true }), /Auto mode is turned off/);
    });
});

describe("image generation", () => {
    function images(over: { quota?: string | null; ok?: boolean; body?: any; perHour?: number } = {}) {
        const rows: any[] = [];
        const saved: any[] = [];
        const svc = new ImageService({
            apiKey: "sk-test", model: "gpt-image-1", perHour: over.perHour,
            docs: { saveFile: async (_u: string, _s: any, name: string, mime: string, buf: Buffer) => { saved.push({ name, mime, size: buf.length }); return { id: "f1", kind: "file", filename: name, size: buf.length, created_at: new Date() }; } } as any,
            usage: { record: async (e: any) => { rows.push(e); } } as any,
            quota: async () => over.quota ?? null,
            fetchFn: (async () => ({
                ok: over.ok ?? true, status: over.ok === false ? 400 : 200,
                json: async () => over.body ?? { data: [{ b64_json: Buffer.from("png").toString("base64") }], usage: { input_tokens: 100, output_tokens: 4000 } },
            })) as any,
        });
        return { svc, rows, saved };
    }

    it("saves the picture and charges its tokens to the user's credits", async () => {
        const { svc, rows, saved } = images();
        const f = await svc.generate("u", "s", { prompt: "an gluon reading a book at night" });
        assert.equal(f.id, "f1");
        assert.match(saved[0].name, /^an gluon reading a book at\.png$/);
        assert.equal(rows[0].kind, "image");
        assert.equal(rows[0].byok, false);
        assert.equal(rows[0].costUsd, (100 * 5 + 4000 * 40) / 1e6);
    });

    it("stops when over the plan, at the hourly limit, and on a safety refusal", async () => {
        await assert.rejects(images({ quota: "Over your plan" }).svc.generate("u", null, { prompt: "x" }), /Over your plan/);
        const limited = images({ perHour: 1 });
        await limited.svc.generate("u", null, { prompt: "x" });
        await assert.rejects(limited.svc.generate("u", null, { prompt: "y" }), /last hour/);
        const refused = images({ ok: false, body: { error: { code: "moderation_blocked", message: "safety" } } });
        await assert.rejects(refused.svc.generate("u", null, { prompt: "x" }), /safety rules/);
        assert.equal(refused.rows.length, 0, "nothing charged");
    });
});

describe("web search tool version", () => {
    it("uses the newer tool on Claude 4.6 and later", () => {
        assert.equal(webSearchToolType("claude-opus-5-5"), "web_search_20260318");
        assert.equal(webSearchToolType("claude-sonnet-4-6"), "web_search_20260318");
        assert.equal(webSearchToolType("claude-haiku-4-5"), "web_search_20250305");
        assert.equal(webSearchToolType("claude-opus-4-5"), "web_search_20250305");
    });
});

describe("routing rules (research-informed)", () => {
    const sig = (difficulty: any, extra: any = {}) => ({ difficulty, task: "other", web: false, image: false, confidence: 0.9, by: "model", reason: "", ...extra }) as any;
    const f = (t: string, extra: any = {}) => ({ text: t, hasImage: false, hasFile: false, ...extra });

    it("explicit intent moves the difficulty", () => {
        assert.equal(intentOf("Think hard about this: is 2^61-1 prime?"), "deep");
        assert.equal(intentOf("quick question, what's a monad"), "quick");
        assert.equal(adjust(sig(2), f("explain monads step by step"), { bias: "balanced" }).difficulty, 4);
        assert.equal(adjust(sig(3), f("briefly, what is Kubernetes?"), { bias: "balanced" }).difficulty, 2);
        assert.equal(adjust(sig(5), f("briefly, prove it"), { bias: "balanced" }).difficulty, 5, "quick doesn't make hard work easy");
    });

    it("rounds up when the classifier is unsure, more so on quality", () => {
        assert.equal(adjust(sig(2, { confidence: 0.5 }), f("x"), { bias: "balanced" }).difficulty, 3);
        assert.equal(adjust(sig(2, { confidence: 0.5 }), f("x"), { bias: "economy" }).difficulty, 2);
        assert.equal(adjust(sig(2, { confidence: 0.7 }), f("x"), { bias: "quality" }).difficulty, 3);
    });

    it("the dial moves the thresholds", () => {
        assert.deepEqual([1, 2, 3, 4, 5].map((d) => tierFor(d as any, "economy")), ["basic", "basic", "standard", "standard", "advanced"]);
        assert.deepEqual([1, 2, 3, 4, 5].map((d) => tierFor(d as any, "balanced")), ["basic", "basic", "standard", "advanced", "advanced"]);
        assert.deepEqual([1, 2, 3, 4, 5].map((d) => tierFor(d as any, "quality")), ["basic", "standard", "standard", "advanced", "advanced"]);
    });

    it("short follow-ups to hard work stay on a capable model; document tools need one", () => {
        assert.equal(adjust(sig(1), f("and in Python?"), { bias: "balanced", followUpOf: "advanced" }).difficulty, 3);
        assert.equal(adjust(sig(1), f("and in Python?"), { bias: "balanced", followUpOf: "basic" }).difficulty, 1);
        assert.equal(adjust(sig(2), f("make a budget sheet"), { bias: "balanced", docsPack: true }).difficulty, 3);
        assert.equal(adjust(sig(2), f("x"), { bias: "balanced", learnedFloor: 3 }).notes.includes("raised from past answers"), true);
    });

    it("live questions go to research by rule; writing about releases doesn't", () => {
        assert.equal(ruleFor(f("What's the latest news on the RBI rate decision?"))?.web, true);
        assert.equal(ruleFor(f("current price of gold in Delhi?"))?.web, true);
        assert.equal(ruleFor(f("Write a release announcement for the latest version of our app")), null);
        // Asking about a picture isn't asking for one.
        assert.equal(ruleFor(f("describe this image and make it a caption"))?.image, undefined);
        assert.equal(ruleFor(f("design a poster for our Diwali sale"))?.image, true);
    });

    it("learns from re-asks, but not from a handful", () => {
        assert.ok(wilsonLow(2, 10) < 0.10, "2 of 10 is too little to trust");
        const floors = learnedFloors([
            { task: "coding", tier: "basic", total: 40, escalated: 12 },     // 30% re-asked
            { task: "chat", tier: "basic", total: 200, escalated: 4 },       // 2%
            { task: "math", tier: "standard", total: 10, escalated: 6 },     // too few
            { task: "analysis", tier: "standard", total: 60, escalated: 20 },
        ]);
        assert.equal(floors.get("coding"), 3);
        assert.equal(floors.get("chat"), undefined);
        assert.equal(floors.get("math"), undefined);
        assert.equal(floors.get("analysis"), 4);
    });

    it("task routes send coding work to the coding model; learning is logged and marked", async () => {
        const deepseek = fakeLLM("deepseek", ["deepseek-flash"], { classify: '{"difficulty":4,"task":"coding","web":false,"image":false,"confidence":0.9}' });
        const anthropic = fakeLLM("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"]);
        const platform = new Map<string, any>([["deepseek", deepseek], ["anthropic", anthropic]]);
        const logged: any[] = [];
        const marked: string[] = [];
        const log = { log: async (e: any) => { logged.push(e); }, markEscalated: async (_u: string, s: string) => { marked.push(s); return true; }, stats: async () => [] } as any;
        const router = new AutoRouter({
            platform, log,
            settings: memorySettings({ specialists: [{ task: "coding", tiers: ["advanced"], models: [{ provider: "anthropic", model: "claude-sonnet-5-5" }] }] }),
        });
        const d = await router.route(text("Refactor this service to use dependency injection and add retries"), { userId: "u", sessionId: "s" });
        assert.equal(d.tier, "advanced");
        assert.equal(d.specialist, true);
        assert.equal(d.candidates[0].model, "claude-sonnet-5-5");
        await new Promise((r) => setTimeout(r, 5));
        assert.equal(logged[0].task, "coding");
        await router.route(text("Refactor this service"), { userId: "u", sessionId: "s", forced: "advanced" });
        assert.deepEqual(marked, ["s"]);
        // The owner's "Try a message" doesn't log or count as the chat's history.
        await router.route(text("hello there friend, how are you"), { userId: "u", sessionId: "t", dryRun: true });
        assert.equal(logged.length, 2);
    });
});
