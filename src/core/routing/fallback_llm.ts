import { ChatRunOptions, ILLM, SummarizeContext, SummarizeOptions } from "../../interfaces/illm";
import { LLMMessage, Tool } from "../../types/llm_message";
import { logger, metrics } from "../../infra/observability";
import type { AutoDecision, Candidate } from "./auto_router";
import { TIER_INFO } from "./auto_routes";

// Errors no other model would fix: the user's plan, the user stopping, a
// refusal (another provider shouldn't be used to get around it), a cut-off.
const FINAL = new Set(["quota_exceeded", "refusal", "max_tokens", "cancelled"]);
// Chunks that don't show the user anything: a failure after only these can
// still move to the next model.
const SILENT = new Set(["usage_increment", "usage", "context_compacted", "privacy", "auto_route"]);

// What the chat shows above the answer: "Auto · Standard → Claude Sonnet 5.6".
export type AutoRouteEvent = {
    type: "auto_route";
    tier: AutoDecision["tier"];
    tierLabel: string;
    task: AutoDecision["task"];
    difficulty: AutoDecision["difficulty"];
    provider: string;
    model: string;
    reason: string;
    by: AutoDecision["by"];
    webSearch: boolean;
    fallback?: { from: string; code: string };
};

// One Auto mode answer over a route's models: the first answers; if it fails
// before writing anything, the next one takes over (the user's message is
// already saved, so it isn't sent again). Each model is still wrapped in
// usage tracking, so every call is recorded on its own provider.
export class FallbackLLM implements ILLM {
    constructor(
        private decision: AutoDecision,
        // The run for one model (its own "you are model X" line, web search only where supported).
        private runFor: (c: Candidate) => ChatRunOptions,
    ) {}

    private get primary(): Candidate { return this.decision.candidates[0]; }

    chat(messages: LLMMessage[], tools: Tool[]) { return this.primary.llm.chat(messages, tools); }
    summarizeChat(message: any, userId: string, sessionId: string) { return this.primary.llm.summarizeChat(message, userId, sessionId); }
    summarize(system: string, text: string, ctx?: SummarizeContext, opts?: SummarizeOptions) {
        if (!this.primary.llm.summarize) return Promise.reject(new Error("This model can't summarize chats"));
        return this.primary.llm.summarize(system, text, ctx, { model: this.primary.model, ...opts });
    }
    getProvider() { return this.primary.llm.getProvider(); }
    getModel() { return this.primary.model; }
    getModels() { return [this.primary.model]; }
    supportsTools() { return this.primary.llm.supportsTools(); }

    async *chatStream(messages: LLMMessage[], userId: string, sessionId: string, apiKey: string, signal: AbortSignal): AsyncGenerator<LLMMessage, void, unknown> {
        const { candidates } = this.decision;
        let previous: { from: string; code: string } | undefined;
        for (const [i, c] of candidates.entries()) {
            const run = this.runFor(c);
            yield this.event(c, !!run.webSearch, previous) as unknown as LLMMessage;
            const last = i === candidates.length - 1;
            let shown = false;
            let failed: { code: string; chunk: LLMMessage } | null = null;
            // Only the first model gets the new message; it saves it, the next ones read it from the chat.
            for await (const chunk of c.llm.chatStream(i === 0 ? messages : [], userId, sessionId, apiKey, signal, c.model, run)) {
                const type = String((chunk as any).type ?? "");
                if (type === "error" && !shown && !last && !signal.aborted && !FINAL.has(String((chunk as any).code ?? ""))) {
                    failed = { code: String((chunk as any).code ?? "error"), chunk };
                    break;
                }
                if (!SILENT.has(type) && type !== "error") shown = true;
                yield chunk;
            }
            if (!failed) return;
            metrics.autoFallbacks?.inc({ provider: c.provider, code: failed.code.slice(0, 40) });
            logger.warn({ sessionId, provider: c.provider, model: c.model, code: failed.code, next: candidates[i + 1].model }, "auto mode: model failed, trying the next one");
            previous = { from: c.model, code: failed.code };
        }
    }

    private event(c: Candidate, webSearch: boolean, fallback?: { from: string; code: string }): AutoRouteEvent {
        const d = this.decision;
        return {
            type: "auto_route", tier: d.tier, tierLabel: TIER_INFO[d.tier].label, task: d.task, difficulty: d.difficulty, provider: c.provider, model: c.model,
            reason: d.reason, by: d.by, webSearch, ...(fallback ? { fallback } : {}),
        };
    }
}
