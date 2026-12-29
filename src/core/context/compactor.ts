import { ILLM } from "../../interfaces/illm";
import { LLMMessage } from "../../types/llm_message";
import { CompactOutcome, contextEngine } from "./context_engine";

type Deps = {
    messages: { loadMessages(sessionId: string, userId?: string): Promise<LLMMessage[]> };
    events?: { publish(userId: string, event: { type: "context.compacted"; sessionId: string; auto: boolean; messages: number }): void };
};

export class CompactError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
    }
}

// Chat compaction outside a turn (the way Claude does it):
//   - afterTurn: once a reply is done, if the chat is close to its budget,
//     summarize now in the background, so the next message doesn't wait;
//   - compactNow: the user's "Compact now", optionally saying what to keep.
// The summary is written by the chat's own model and recorded as compaction
// usage on the chat (UsageTrackingLLM.summarize). The web app is told through
// the live events, so it can show "Earlier messages summarized".
export class ChatCompactor {
    private running = new Set<string>();

    constructor(private deps: Deps) {}

    afterTurn(userId: string, sessionId: string, llm: ILLM, model: string): void {
        const engine = contextEngine();
        if (!engine.compact || !engine.needsCompaction || !llm.summarize || this.running.has(sessionId)) return;
        this.running.add(sessionId);
        void (async () => {
            try {
                const history = await this.deps.messages.loadMessages(sessionId);
                if (!(await engine.needsCompaction!(history, sessionId, model))) return;
                const out = await engine.compact!(history, { sessionId, model, summarize: (s, t) => llm.summarize!(s, t, { userId, sessionId }) });
                if (out.compacted) this.deps.events?.publish(userId, { type: "context.compacted", sessionId, auto: true, messages: out.summarizedMessages });
            } catch (err) {
                // The next turn compacts by itself if it still needs to.
                console.warn(`[context] background compaction of ${sessionId.slice(0, 8)} skipped: ${err instanceof Error ? err.message : err}`);
            } finally {
                this.running.delete(sessionId);
            }
        })();
    }

    async compactNow(userId: string, sessionId: string, llm: ILLM, model: string, focus?: string): Promise<CompactOutcome> {
        const engine = contextEngine();
        if (!engine.compact) throw new CompactError("Chat summaries are turned off on this server (CONTEXT_ENGINE=window).", 409);
        if (!llm.summarize) throw new CompactError("This model can't summarize chats.", 409);
        if (this.running.has(sessionId)) throw new CompactError("This chat is already being summarized.", 409);
        this.running.add(sessionId);
        try {
            const history = await this.deps.messages.loadMessages(sessionId, userId);
            const out = await engine.compact(history, { sessionId, model, manual: true, focus, summarize: (s, t) => llm.summarize!(s, t, { userId, sessionId }) });
            if (out.compacted) this.deps.events?.publish(userId, { type: "context.compacted", sessionId, auto: false, messages: out.summarizedMessages });
            return out;
        } catch (err) {
            if (err instanceof CompactError) throw err;
            const e = err as { status?: number; message?: string };
            throw new CompactError(e?.message || "The summary couldn't be written. Try again.", e?.status === 402 ? 402 : 502);
        } finally {
            this.running.delete(sessionId);
        }
    }

    async state(sessionId: string): Promise<{ summarized: boolean; uptoIndex: number }> {
        return (await contextEngine().state?.(sessionId)) ?? { summarized: false, uptoIndex: 0 };
    }
}
