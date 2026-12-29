import { TokenCounts } from "../repository/usage_repository";

// Prices in US dollars per million tokens. Each usage row stores its cost at
// the time of the call (token_usage.cost_usd), so a price change only affects
// new usage. The live prices come from the model_prices table (PriceBook,
// edited on the admin "Model prices" page and checked daily against a public
// price list); SEED_PRICES fills that table the first time and is the price
// list when no PriceBook is installed (tests, scripts). Models with no price
// are recorded with no cost (and logged once).
//   cacheWrite ≈ 1.25 × input (5-minute prompt cache)
export type Price = { input: number; output: number; cacheRead: number; cacheWrite: number };

export const SEED_PRICES: Record<string, Price> = {
    "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    // Prompts up to 100K tokens; cache read assumed at 0.1 × input.
    "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    "claude-opus-4-7": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
    "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
    // Starting values from public listings (Dec 2026); the daily price sync and
    // the "Model prices" page correct them. DeepSeek: peak rates (off-peak is half).
    "gpt-6-astra": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
    "deepseek-flash": { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
    "deepseek-v4-pro": { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 1.32 },
    // Image generation: text in, image tokens out.
    "gpt-image-1": { input: 5, output: 40, cacheRead: 1.25, cacheWrite: 5 },
};

// "anthropic/claude-opus-5-5" (OpenRouter) and dated ids ("…-20260101") price as the base model.
export const normalizeModelId = (model: string) =>
    model.trim().toLowerCase().split("/").pop()!.replace(/:.*$/, "").replace(/-\d{8}$/, "");

type Lookup = (id: string) => Price | undefined;
let lookup: Lookup = (id) => SEED_PRICES[id];

// The PriceBook installs itself here; null puts the seed list back.
export function setPriceLookup(fn: Lookup | null): void {
    lookup = fn ?? ((id) => SEED_PRICES[id]);
    unpriced.clear();
}

export function priceOf(model: string): Price | undefined {
    return lookup(normalizeModelId(model));
}

const unpriced = new Set<string>();

// Models that cost more per token once one request's input (fresh + cached)
// passes `above` tokens; the higher rate applies to that whole request.
// inputX scales input and cache prices, outputX the output price.
export const LONG_CONTEXT: Record<string, { above: number; inputX: number; outputX: number }> = {
    "claude-haiku-5-5": { above: 100_000, inputX: 5, outputX: 5 },     // $0.50 / $2.50
    "gpt-6-astra": { above: 272_000, inputX: 2, outputX: 1.5 },        // $20 / $75
};

// The price for one request of these counts (long-prompt rate included).
export function priceFor(p: Price, model: string, c: TokenCounts): Price {
    const long = LONG_CONTEXT[normalizeModelId(model)];
    if (!long || c.input_tokens + c.cache_read_tokens + c.cache_write_tokens <= long.above) return p;
    return { input: p.input * long.inputX, output: p.output * long.outputX, cacheRead: p.cacheRead * long.inputX, cacheWrite: p.cacheWrite * long.inputX };
}

// One request's cost from the price list (null: the model has no price).
export function estimateCostUsd(model: string | null | undefined, c: TokenCounts): number | null {
    const p = model ? priceOf(model) : undefined;
    if (!p) {
        if (model && !unpriced.has(model)) {
            unpriced.add(model);
            console.warn(`[usage] no price for model "${model}": charged at the cheapest known price until it has one (add it on the admin "Model prices" page)`);
        }
        return null;
    }
    return costAt(priceFor(p, model!, c), c);
}

// ── credits: what plans are measured in ─────────────────────────────
// One credit = $0.001 of model cost, so every model, cache read and
// estimate counts by what it really costs. A model with no price counts at
// FALLBACK_PRICE, so it's never free.
export const CREDIT_USD = 0.001;
// A model with no price yet is charged at the cheapest known price, so a
// missing price never overcharges a user (and is never free). The daily
// price sync adds models in use that have no price.
const FALLBACK_PRICE: Price = Object.values(SEED_PRICES).reduce((a, b) => (b.output < a.output ? b : a));

const costAt = (p: Price, c: TokenCounts) =>
    (c.input_tokens * p.input + c.output_tokens * p.output + c.cache_read_tokens * p.cacheRead + c.cache_write_tokens * p.cacheWrite) / 1_000_000;

// The cost of usage that has no stored cost: today's price list, else the fallback price.
export function costOrFallbackUsd(model: string | null | undefined, c: TokenCounts): number {
    return estimateCostUsd(model, c) ?? costAt(FALLBACK_PRICE, c);
}

// What a group of usage rows cost: the cost stored with the rows that have
// one, plus the rest (older rows, unpriced models) at today's price or the
// fallback. The balance and the usage reports both use this, so they agree.
export function chargedCostUsd(model: string | null | undefined, storedUsd: number, uncosted: TokenCounts): number {
    const tokens = uncosted.input_tokens + uncosted.output_tokens + uncosted.cache_read_tokens + uncosted.cache_write_tokens;
    return (Number(storedUsd) || 0) + (tokens ? costOrFallbackUsd(model, uncosted) : 0);
}

export const usdToCredits = (usd: number) => usd / CREDIT_USD;

// A rough price level for model pickers: 1 cheap, 2 standard, 3 premium
// (by output price per million tokens); null when unpriced.
export function priceTier(model: string | null | undefined): 1 | 2 | 3 | null {
    const p = model ? priceOf(model) : undefined;
    if (!p) return null;
    return p.output <= 5 ? 1 : p.output <= 20 ? 2 : 3;
}
