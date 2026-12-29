// Model prices in the database: the PriceBook as the app's price list, owner
// edits, the daily sync with the public price list (auto-apply vs. approval)
// and the daily bill check. Uses an in-memory repository and a fake fetch.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { PriceBook, changeOf, fullPrice } from "../../src/service/pricing/price_book";
import { fetchAnthropicBill, fetchListedPrices, fetchOpenAIBill, listPriceId } from "../../src/service/pricing/price_sources";
import { estimateCostUsd, setPriceLookup } from "../../src/service/usage_pricing";
import type { NewPrice, PriceRow } from "../../src/repository/price_repository";

function memoryRepo(opts: { inUse?: string[]; recorded?: Record<string, number> } = {}) {
    let rows: PriceRow[] = [];
    let nextId = 1;
    const saved: any[] = [];
    const now = () => Date.now();
    const repo = {
        rows: () => rows,
        saved,
        async seed(prices: Record<string, any>) {
            let n = 0;
            for (const [model, p] of Object.entries(prices)) {
                if (rows.some((r) => r.model === model)) continue;
                await repo.insert({ ...p, model, source: "seed", status: "active", effectiveFrom: new Date("2000-01-01") });
                n++;
            }
            return n;
        },
        async insert(p: NewPrice) {
            const row = {
                id: nextId++, model: p.model, input: p.input, output: p.output, cacheRead: p.cacheRead, cacheWrite: p.cacheWrite,
                effectiveFrom: p.effectiveFrom ?? new Date(), source: p.source, status: p.status, note: p.note ?? null,
                createdBy: p.createdBy ?? null, createdAt: new Date(), decidedBy: null, decidedAt: null,
            } as PriceRow;
            rows.push(row);
            return row;
        },
        async current() {
            const best = new Map<string, PriceRow>();
            for (const r of rows) {
                if (r.status !== "active" || r.effectiveFrom.getTime() > now()) continue;
                const b = best.get(r.model);
                if (!b || r.effectiveFrom > b.effectiveFrom || (+r.effectiveFrom === +b.effectiveFrom && r.id > b.id)) best.set(r.model, r);
            }
            return [...best.values()];
        },
        async scheduled() { return rows.filter((r) => r.status === "active" && r.effectiveFrom.getTime() > now()); },
        async pending() { return rows.filter((r) => r.status === "pending"); },
        async dropPending(model: string) { rows = rows.filter((r) => !(r.model === model && r.status === "pending")); },
        async decide(id: number, status: "active" | "rejected", by: string) {
            const r = rows.find((x) => x.id === id && x.status === "pending");
            if (!r) return null;
            Object.assign(r, { status, decidedBy: by, decidedAt: new Date() });
            if (status === "active" && r.effectiveFrom.getTime() < now()) r.effectiveFrom = new Date();
            return r;
        },
        async modelsInUse() { return (opts.inUse ?? []).map((model) => ({ model, rows: 1, uncosted: 1, lastUsed: new Date() })); },
        async recordedCost(providers: string[], day: string) { return opts.recorded?.[`${providers[0]}:${day}`] ?? 0; },
        async saveReconciliation(r: any) { saved.push(r); },
    };
    return repo;
}

const fakeDb = { withTransaction: async (fn: any) => fn(), query: async () => ({ rows: [{ ok: true }], rowCount: 1 }) } as any;

function fakeFetch(routes: Record<string, any | ((url: string) => any)>) {
    const calls: { url: string; headers?: Record<string, string> }[] = [];
    const fn = async (url: string, init?: any) => {
        calls.push({ url, headers: init?.headers });
        const key = Object.keys(routes).find((k) => url.startsWith(k));
        if (!key) return { ok: false, status: 404, json: async () => ({}), text: async () => "not found" };
        const v = routes[key];
        const body = typeof v === "function" ? v(url) : v;
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    };
    return Object.assign(fn, { calls });
}

const perToken = (usdPerMillion: number) => String(usdPerMillion / 1e6);
const listing = (id: string, input: number, output: number, extra: Record<string, string> = {}) =>
    ({ id, pricing: { prompt: perToken(input), completion: perToken(output), ...extra } });

let book: PriceBook | null = null;
afterEach(() => { book?.stop(); book = null; setPriceLookup(null); });

async function newBook(repo: ReturnType<typeof memoryRepo>, models: any[] = [], env: Record<string, string> = {}, extraRoutes = {}) {
    book = new PriceBook({
        db: fakeDb, repo: repo as any, env,
        platformModels: () => [],
        fetchFn: fakeFetch({ "https://openrouter.ai/api/v1/models": { data: models }, ...extraRoutes }) as any,
    });
    await book.init();
    return book;
}

describe("price book", () => {
    it("seeds the table once and becomes the app's price list", async () => {
        const repo = memoryRepo();
        const b = await newBook(repo);
        const seeded = repo.rows().length;
        assert.ok(seeded > 5);
        assert.equal(b.get("claude-opus-5-6")?.input, 4);
        // A second start doesn't add rows.
        await repo.seed({ "claude-opus-5-6": { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } });
        assert.equal(repo.rows().length, seeded);
        // Usage costs now come from the book: a manual change shows up immediately.
        await b.setPrice({ model: "claude-opus-5-6", input: 10, output: 20, cacheRead: 1, cacheWrite: 12.5 }, "owner");
        assert.equal(estimateCostUsd("claude-opus-5-6", { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }), 10);
        assert.equal(estimateCostUsd("anthropic/claude-opus-5-6-20260401", { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }), 10);
    });

    it("rejects bad prices and keeps a future price for later", async () => {
        const repo = memoryRepo();
        const b = await newBook(repo);
        await assert.rejects(b.setPrice({ model: "x-model", input: -1, output: 1, cacheRead: 0, cacheWrite: 0 }, "o"), /input/);
        await assert.rejects(b.setPrice({ model: "", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, "o"), /model id/);
        const later = new Date(Date.now() + 86_400_000);
        await b.setPrice({ model: "claude-sonnet-5-6", input: 9, output: 9, cacheRead: 0, cacheWrite: 0, effectiveFrom: later }, "o");
        assert.equal(b.get("claude-sonnet-5-6")?.input, 2, "still today's price");
        assert.equal((await repo.scheduled()).length, 1);
    });

    it("sync applies small changes, holds large ones and adds unpriced models in use", async () => {
        const repo = memoryRepo({ inUse: ["deepseek-chat"] });
        const b = await newBook(repo, [
            listing("anthropic/claude-sonnet-5.6", 2.2, 11),             // +10%: applied
            listing("anthropic/claude-opus-5.6", 8, 40),                 // +100%: approval
            listing("deepseek/deepseek-chat", 0.27, 1.1, { input_cache_read: perToken(0.07) }),
            listing("anthropic/claude-haiku-5.5:free", 0, 0),            // variant: ignored
            listing("anthropic/claude-haiku-5.5", 0.1, 0.5),             // unchanged
        ]);
        const report = await b.sync();
        assert.equal(report.error, undefined);
        assert.deepEqual(report.applied.map((x) => x.model), ["claude-sonnet-5-6"]);
        assert.deepEqual(report.pending.map((x) => x.model), ["claude-opus-5-6"]);
        assert.deepEqual(report.added, ["deepseek-chat"]);
        assert.ok(report.unchanged.includes("claude-haiku-5-5"));

        assert.equal(b.get("claude-sonnet-5-6")?.input, 2.2);
        assert.equal(b.get("claude-sonnet-5-6")?.cacheRead, 0.1, "cache price the list doesn't give is kept");
        assert.equal(b.get("claude-opus-5-6")?.input, 4, "large change waits");
        assert.equal(b.get("deepseek-chat")?.cacheRead, 0.07);

        // Running again doesn't pile up suggestions.
        await b.sync();
        assert.equal((await repo.pending()).length, 1);

        // Approving makes it the price.
        const [p] = await repo.pending();
        await b.decide(p.id, true, "owner");
        assert.equal(b.get("claude-opus-5-6")?.input, 8);
        await assert.rejects(b.decide(p.id, true, "owner"), /already handled/);
    });

    it("never changes a price the owner set by hand without approval", async () => {
        const repo = memoryRepo();
        const b = await newBook(repo, [listing("anthropic/claude-sonnet-5.6", 2.1, 10.5)]);
        await b.setPrice({ model: "claude-sonnet-5-6", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, "owner");
        const report = await b.sync();
        assert.deepEqual(report.pending.map((x) => x.model), ["claude-sonnet-5-6"]);
        assert.equal(b.get("claude-sonnet-5-6")?.input, 2);
        // A new manual price clears the open suggestion.
        await b.setPrice({ model: "claude-sonnet-5-6", input: 2.1, output: 10.5, cacheRead: 0.1, cacheWrite: 2.5 }, "owner");
        assert.equal((await repo.pending()).length, 0);
    });

    it("a failed price list fetch leaves prices alone", async () => {
        const repo = memoryRepo();
        book = new PriceBook({ db: fakeDb, repo: repo as any, fetchFn: fakeFetch({}) as any });
        await book.init();
        const report = await book.sync();
        assert.match(report.error ?? "", /404/);
        assert.equal(book.get("claude-opus-5-6")?.input, 4);
    });
});

describe("price sources", () => {
    it("maps the public list's ids and per-token prices", async () => {
        assert.equal(listPriceId("anthropic/claude-3.5-sonnet:beta"), "claude-3-5-sonnet");
        const m = await fetchListedPrices(fakeFetch({ "https://openrouter.ai": { data: [
            listing("openai/gpt-4o-mini", 0.15, 0.6),
            { id: "~anthropic/claude-sonnet-latest", pricing: { prompt: perToken(3), completion: perToken(15) } },
            { id: "x/dynamic", pricing: { prompt: "-1", completion: "-1" } },
        ] } }) as any);
        assert.deepEqual(m.get("gpt-4o-mini"), { input: 0.15, output: 0.6 });
        assert.equal(m.size, 1);
    });

    it("fills in missing cache prices by provider", () => {
        assert.deepEqual(fullPrice("claude-x", { input: 4, output: 20 }), { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 });
        assert.deepEqual(fullPrice("gpt-x", { input: 2, output: 8 }), { input: 2, output: 8, cacheRead: 1, cacheWrite: 2 });
        assert.equal(changeOf({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, { input: 1.5, output: 2, cacheRead: 0, cacheWrite: 0 }), 0.5);
    });

    it("reads Anthropic's cost report (cents, paged) and OpenAI's costs (dollars)", async () => {
        const from = new Date("2026-12-25T00:00:00Z"), to = new Date("2026-12-27T00:00:00Z");
        const pages: Record<string, any> = {
            first: { data: [{ starting_at: "2026-12-25T00:00:00Z", results: [{ amount: "150.5" }, { amount: "49.5" }] }], has_more: true, next_page: "p2" },
            p2: { data: [{ starting_at: "2026-12-26T00:00:00Z", results: [] }], has_more: false },
        };
        const f = fakeFetch({ "https://api.anthropic.com/v1/organizations/cost_report": (url: string) => pages[new URL(url).searchParams.get("page") ?? "first"] });
        const a = await fetchAnthropicBill("sk-ant-admin-test", from, to, { fetchFn: f as any });
        assert.deepEqual([...a.entries()], [["2026-12-25", 2], ["2026-12-26", 0]]);
        assert.equal(f.calls[0].headers?.["x-api-key"], "sk-ant-admin-test");

        const o = await fetchOpenAIBill("sk-admin", from, to, { fetchFn: fakeFetch({ "https://api.openai.com/v1/organization/costs": {
            data: [{ start_time: from.getTime() / 1000, results: [{ amount: { value: 1.25, currency: "usd" } }, { amount: { value: 0.75 } }] }],
            has_more: false,
        } }) as any });
        assert.equal(o.get("2026-12-25"), 2);
    });

    it("the bill check stores each day and flags a large difference", async () => {
        const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
        const repo = memoryRepo({ recorded: { [`anthropic:${yesterday}`]: 8 } });
        const b = await newBook(repo, [], { ANTHROPIC_ADMIN_KEY: "k" }, {
            "https://api.anthropic.com": { data: [{ starting_at: `${yesterday}T00:00:00Z`, results: [{ amount: "1000" }] }], has_more: false },
        });
        const report = await b.reconcile();
        assert.deepEqual(report.skipped, ["openai"]);
        assert.equal(report.rows.length, 1);
        assert.equal(report.rows[0].billedUsd, 10);
        assert.equal(report.rows[0].diffPct, -20);
        assert.equal(report.rows[0].flagged, true);
        assert.equal(repo.saved.length, 1);
    });
});
