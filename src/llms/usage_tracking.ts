import { ChatRunOptions, ILLM, SummarizeContext, SummarizeOptions } from "../interfaces/illm";
import { emptyCounts, TokenCounts, totalTokens, UsageRepository } from "../repository/usage_repository";
import { LLMMessage, Tool } from "../types/llm_message";
import { metrics } from "../infra/observability";
import { costOrFallbackUsd, estimateCostUsd } from "../service/usage_pricing";
import { estimateTokens } from "./token_estimate";

function countTokens(provider: string, kind: string, byok: boolean, usage: Partial<TokenCounts>) {
    const base = { provider, kind, byok };
    metrics.llmTokens.inc({ ...base, direction: "input" }, (usage.input_tokens || 0) + (usage.cache_read_tokens || 0) + (usage.cache_write_tokens || 0));
    metrics.llmTokens.inc({ ...base, direction: "output" }, usage.output_tokens || 0);
}

// Providers report each model call's tokens as an internal chunk:
//   { type: "usage_increment", usage: TokenCounts, model, kind?: "title" }
//   estimated: the provider didn't report this call's usage (see estimatedUsage).
//   cost_usd: what the provider says the call cost, when it says (OpenRouter).
export type UsageIncrement = { type: "usage_increment"; usage: TokenCounts; model?: string; kind?: UsageKind; estimated?: boolean; cost_usd?: number };
// "compaction": the context engine summarizing older messages of a long chat.
// "routing": Auto mode's classifier picking a model. "web_search": the
// provider's per-search fee (cost only, no tokens). "image": image generation.
export type UsageKind = "chat" | "title" | "compaction" | "routing" | "web_search" | "image";

// Providers report usage only when a call completes. When the user presses
// Stop, or the stream breaks after the model started writing, the provider
// has still billed the input and the output so far, so record an estimate
// instead of nothing (otherwise those calls are free on the Usage page and
// the quota). `request` is the body sent (or its messages and tools);
// `output` everything the model wrote (or its length), tool-call arguments included. The row
// is marked estimated so reports and invoices can tell it apart.
export function estimatedUsage(request: unknown, output: string | number, model?: string): LLMMessage {
    const outChars = typeof output === "number" ? output : output.length;
    return {
        ...usageIncrement({ input_tokens: estimateTokens(request), output_tokens: Math.ceil(Math.max(0, outChars) / 4) }, model),
        estimated: true,
    } as unknown as LLMMessage;
}

export function usageIncrement(usage: Partial<TokenCounts>, model?: string, kind: UsageKind = "chat"): LLMMessage {
    const counts = emptyCounts();
    // Providers occasionally send null or fractional values; billing needs whole, non-negative numbers.
    for (const k of Object.keys(counts) as (keyof TokenCounts)[]) counts[k] = Math.max(0, Math.round(Number(usage[k]) || 0));
    return { type: "usage_increment", usage: counts, model, kind } as unknown as LLMMessage;
}

// A per-call fee with no tokens (a web search, an image), as its own usage row.
export function feeIncrement(kind: Exclude<UsageKind, "chat">, usd: number, model?: string): LLMMessage {
    return { ...usageIncrement({}, model, kind), cost_usd: Math.max(0, usd) } as unknown as LLMMessage;
}

// Providers charge web searches per search ($10 per 1,000 on Claude and OpenAI).
export const WEB_SEARCH_USD = Number(process.env.WEB_SEARCH_USD_PER_CALL ?? 0.01);

// What one call cost: the provider's own figure, else the price list (null: unpriced model).
const costOf = (inc: UsageIncrement, model: string | undefined) =>
    typeof inc.cost_usd === "number" && Number.isFinite(inc.cost_usd) ? inc.cost_usd : estimateCostUsd(model, inc.usage);

// Usage rows are what customers are charged for: a failed write is retried
// before it's given up (and logged with the numbers, so it can be re-entered).
async function recordWithRetry(usage: UsageRepository, entry: Parameters<UsageRepository["record"]>[0]): Promise<void> {
    for (let attempt = 1; ; attempt++) {
        try {
            await usage.record(entry);
            return;
        } catch (e) {
            if (attempt >= 3) {
                console.error("[usage] LOST usage row after 3 attempts:", JSON.stringify(entry), e);
                return;
            }
            await new Promise((r) => setTimeout(r, 200 * attempt));
        }
    }
}

function add(into: TokenCounts, more: TokenCounts) {
    into.input_tokens += more.input_tokens || 0;
    into.output_tokens += more.output_tokens || 0;
    into.cache_read_tokens += more.cache_read_tokens || 0;
    into.cache_write_tokens += more.cache_write_tokens || 0;
}

/**
 * Wraps a provider so every chat turn's token usage is recorded — for the web
 * chat, WhatsApp, agents, schedules and pipelines alike, since they all go
 * through chatStream. Per turn it:
 *  - sums the provider's usage_increment chunks (one per model call),
 *  - saves one token_usage row (plus one per title generation),
 *  - stores the total on the turn's final reply (metadata.usage),
 *  - emits a single { type: "usage" } chunk before the turn's last chunk.
 */
export class UsageTrackingLLM implements ILLM {
    // Set once at startup (billing): returns a message when the user can't
    // run a model — no active plan, or (on app models) no credit left.
    // Applies to every feature, since they all call chatStream through this
    // wrapper. pendingUsd: what the turn in progress has cost so far (not yet
    // saved), so a long agent run stops between model calls once the credit
    // is used up. byok: the user's own API key (needs the plan, not credit).
    static quotaGate: ((userId: string, pendingUsd?: number, opts?: { byok?: boolean }) => Promise<string | null>) | null = null;

    // `byok`: this provider runs on the user's own API key — no quota check,
    // and its usage is recorded as BYOK (excluded from the plan's quota).
    constructor(private inner: ILLM, private usage: UsageRepository, private byok: { keyId: string | null } | null = null) {}

    chat(messages: LLMMessage[], tools: Tool[]) { return this.inner.chat(messages, tools); }
    summarizeChat(message: any, userId: string, sessionId: string) { return this.inner.summarizeChat(message, userId, sessionId); }

    // A compaction outside a turn (background or "Compact now"): recorded as
    // compaction usage on the chat, on this provider's key (app or the user's own).
    async summarize(system: string, text: string, ctx?: SummarizeContext, opts?: SummarizeOptions) {
        if (!this.inner.summarize) throw new Error("This model can't summarize chats");
        // Same check as a chat turn (own keys need the plan, not credit).
        if (ctx && UsageTrackingLLM.quotaGate) {
            const blocked = await UsageTrackingLLM.quotaGate(ctx.userId, 0, { byok: !!this.byok }).catch(() => null);
            if (blocked) throw Object.assign(new Error(blocked), { status: 402, code: "quota_exceeded" });
        }
        const res = await this.inner.summarize(system, text, ctx, opts);
        if (ctx && res.usage) {
            const kind = ctx.kind ?? "compaction";
            const inc = usageIncrement(res.usage, res.model) as unknown as UsageIncrement;
            countTokens(this.inner.getProvider(), kind, !!this.byok, inc.usage);
            await recordWithRetry(this.usage, {
                userId: ctx.userId, sessionId: ctx.sessionId, kind, provider: this.inner.getProvider(), model: res.model,
                byok: !!this.byok, keyId: this.byok?.keyId ?? null, ...inc.usage, costUsd: costOf(inc, res.model),
            });
        }
        return res;
    }
    getProvider() { return this.inner.getProvider(); }
    getModel() { return this.inner.getModel(); }
    getModels() { return this.inner.getModels?.() ?? [this.inner.getModel()]; }
    supportsTools() { return this.inner.supportsTools(); }

    async *chatStream(messages: LLMMessage[], userId: string, sessionId: string, apiKey: string, signal: AbortSignal, model?: string, run?: ChatRunOptions): AsyncGenerator<LLMMessage, void, unknown> {
        const turn = emptyCounts();
        let requests = 0;
        let estimated = false;
        let cost: number | null = 0;
        let servedBy = model ?? this.inner.getModel();
        let emitted = false;
        const blocked = UsageTrackingLLM.quotaGate ? await UsageTrackingLLM.quotaGate(userId, 0, { byok: !!this.byok }).catch(() => null) : null;
        if (blocked) {
            yield { type: "error", code: "quota_exceeded", message: blocked } as unknown as LLMMessage;
            return;
        }
        const startId = await this.usage.lastMessageId(sessionId).catch(() => 0);

        // Spent so far this turn (chat calls and side calls), for the balance check between calls.
        let pendingUsd = 0;
        let ranOut: string | null = null;
        const gate = !this.byok ? UsageTrackingLLM.quotaGate : null;
        const summary = () => ({ ...turn, total_tokens: totalTokens(turn), requests, model: servedBy, provider: this.inner.getProvider(), byok: !!this.byok, estimated, cost_usd: cost });
        const own = { byok: !!this.byok, keyId: this.byok?.keyId ?? null };

        try {
            for await (const chunk of this.inner.chatStream(messages, userId, sessionId, apiKey, signal, model, run)) {
                if ((chunk as any).type === "usage_increment") {
                    const inc = chunk as unknown as UsageIncrement;
                    if (inc.kind && inc.kind !== "chat") {
                        // Side calls get their own row (still on the user's account / own key).
                        const kind = inc.kind;
                        const sideModel = inc.model ?? servedBy;
                        countTokens(this.inner.getProvider(), kind, !!this.byok, inc.usage);
                        const sideCost = costOf(inc, sideModel);
                        void recordWithRetry(this.usage, { userId, sessionId, kind, provider: this.inner.getProvider(), model: sideModel, ...own, ...inc.usage,
                            estimated: !!inc.estimated, costUsd: sideCost });
                        pendingUsd += sideCost ?? costOrFallbackUsd(sideModel, inc.usage);
                    } else {
                        add(turn, inc.usage);
                        requests++;
                        if (inc.model) servedBy = inc.model;
                        if (inc.estimated) estimated = true;
                        const c = costOf(inc, inc.model ?? servedBy);
                        cost = cost === null || c === null ? null : cost + c;
                        pendingUsd += c ?? costOrFallbackUsd(inc.model ?? servedBy, inc.usage);
                    }
                    // Between model calls: stop a long run once it has used up the credit.
                    if (gate && pendingUsd > 0) {
                        ranOut = await gate(userId, pendingUsd).catch(() => null);
                        if (ranOut) break;
                    }
                    continue;
                }
                // Send the total just before the turn ends, while the client is still listening.
                const ending = chunk.isDone || chunk.type === "error" || chunk.type === "cancelled";
                if (ending && requests > 0 && !emitted) {
                    emitted = true;
                    yield { type: "usage", usage: summary() } as unknown as LLMMessage;
                }
                yield chunk;
            }
            if (requests > 0 && !emitted) { emitted = true; yield { type: "usage", usage: summary() } as unknown as LLMMessage; }
            if (ranOut) {
                yield { type: "error", code: "quota_exceeded", message: `Stopped partway: ${ranOut}` } as unknown as LLMMessage;
            }
        } finally {
            if (requests > 0) {
                countTokens(this.inner.getProvider(), "chat", !!this.byok, turn);
                await recordWithRetry(this.usage, { userId, sessionId, kind: "chat", provider: this.inner.getProvider(), model: servedBy, requests, ...own, ...turn, estimated, costUsd: cost });
                await this.usage.attachToLastReply(sessionId, startId, summary())
                    .catch((e) => console.error("[usage] couldn't attach usage to the reply:", e));
            }
        }
    }
}
