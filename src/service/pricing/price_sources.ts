import type { Price } from "../usage_pricing";

export type FetchFn = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
    ok: boolean;
    status: number;
    json(): Promise<any>;
    text(): Promise<string>;
}>;

const TIMEOUT_MS = 30_000;

async function getJson(fetchFn: FetchFn, url: string, headers: Record<string, string> = {}): Promise<any> {
    const res = await fetchFn(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 300);
        throw new Error(`${new URL(url).host} answered ${res.status}${body ? `: ${body}` : ""}`);
    }
    return res.json();
}

// ── public price list (OpenRouter) ──────────────────────────────────
// Only a source of suggestions: OpenRouter is not used to run models.
// Ids are "anthropic/claude-sonnet-4.6"; ours are "claude-sonnet-4-6".
export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

export const listPriceId = (id: string) =>
    id.trim().toLowerCase().split("/").pop()!.replace(/:.*$/, "").replace(/-\d{8}$/, "").replace(/\./g, "-");

// Partial prices, in US dollars per million tokens. Missing cache prices are
// left out (the list doesn't have them for every model).
export type ListedPrice = Pick<Price, "input" | "output"> & Partial<Pick<Price, "cacheRead" | "cacheWrite">>;

const perMillion = (v: unknown): number | undefined => {
    const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
    // "-1": priced per request (dynamic); negatives and junk aren't usable.
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : undefined;
};

export async function fetchListedPrices(fetchFn: FetchFn = fetch as unknown as FetchFn): Promise<Map<string, ListedPrice>> {
    const body = await getJson(fetchFn, OPENROUTER_MODELS_URL);
    const out = new Map<string, ListedPrice>();
    for (const m of Array.isArray(body?.data) ? body.data : []) {
        const rawId = String(m?.id ?? "");
        // "~…" are moving aliases; ":free" / ":batch" etc. are discounted variants.
        if (!rawId || rawId.startsWith("~") || rawId.includes(":")) continue;
        const input = perMillion(m?.pricing?.prompt);
        const output = perMillion(m?.pricing?.completion);
        // A free listing (0/0) is OpenRouter's promotion, not what the provider charges us.
        if (input === undefined || output === undefined || (input === 0 && output === 0)) continue;
        const price: ListedPrice = { input, output };
        const read = perMillion(m?.pricing?.input_cache_read);
        const write = perMillion(m?.pricing?.input_cache_write);
        if (read !== undefined && read > 0) price.cacheRead = read;
        if (write !== undefined && write > 0) price.cacheWrite = write;
        for (const id of new Set([listPriceId(rawId), m?.canonical_slug ? listPriceId(String(m.canonical_slug)) : ""])) {
            if (id && !out.has(id)) out.set(id, price);
        }
    }
    return out;
}

// ── what the providers really billed ────────────────────────────────
// Both answer per UTC day. Admin keys (not the normal API keys) are needed:
// ANTHROPIC_ADMIN_KEY (sk-ant-admin…) and OPENAI_ADMIN_KEY.
export type DailyBill = Map<string, number>; // "YYYY-MM-DD" → US dollars

const dayOf = (iso: string | number) => new Date(typeof iso === "number" ? iso * 1000 : iso).toISOString().slice(0, 10);
const MAX_PAGES = 20;

// Anthropic cost report: amounts are strings in cents ("123.45" = $1.2345).
export async function fetchAnthropicBill(
    adminKey: string, from: Date, to: Date, opts: { workspaceId?: string; fetchFn?: FetchFn } = {},
): Promise<DailyBill> {
    const fetchFn = opts.fetchFn ?? (fetch as unknown as FetchFn);
    const bill: DailyBill = new Map();
    let page: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
        const q = new URLSearchParams({ starting_at: from.toISOString(), ending_at: to.toISOString(), bucket_width: "1d", limit: "31" });
        if (opts.workspaceId) q.append("group_by[]", "workspace_id");
        if (page) q.set("page", page);
        const body = await getJson(fetchFn, `https://api.anthropic.com/v1/organizations/cost_report?${q}`,
            { "x-api-key": adminKey, "anthropic-version": "2023-06-01" });
        for (const bucket of body?.data ?? []) {
            const day = dayOf(bucket.starting_at);
            for (const r of bucket.results ?? []) {
                if (opts.workspaceId && r.workspace_id !== opts.workspaceId) continue;
                const cents = Number(r.amount);
                if (Number.isFinite(cents)) bill.set(day, (bill.get(day) ?? 0) + cents / 100);
            }
            if (!bill.has(day)) bill.set(day, 0);
        }
        if (!body?.has_more || !body?.next_page) break;
        page = body.next_page;
    }
    return bill;
}

// OpenAI organization costs: amount.value is in dollars.
export async function fetchOpenAIBill(
    adminKey: string, from: Date, to: Date, opts: { projectId?: string; fetchFn?: FetchFn } = {},
): Promise<DailyBill> {
    const fetchFn = opts.fetchFn ?? (fetch as unknown as FetchFn);
    const bill: DailyBill = new Map();
    let page: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
        const q = new URLSearchParams({
            start_time: String(Math.floor(from.getTime() / 1000)),
            end_time: String(Math.floor(to.getTime() / 1000)),
            bucket_width: "1d",
            limit: "31",
        });
        if (opts.projectId) q.append("project_ids", opts.projectId);
        if (page) q.set("page", page);
        const body = await getJson(fetchFn, `https://api.openai.com/v1/organization/costs?${q}`, { authorization: `Bearer ${adminKey}` });
        for (const bucket of body?.data ?? []) {
            const day = dayOf(bucket.start_time);
            for (const r of bucket.results ?? []) {
                const usd = Number(r?.amount?.value);
                if (Number.isFinite(usd)) bill.set(day, (bill.get(day) ?? 0) + usd);
            }
            if (!bill.has(day)) bill.set(day, 0);
        }
        if (!body?.has_more || !body?.next_page) break;
        page = body.next_page;
    }
    return bill;
}
