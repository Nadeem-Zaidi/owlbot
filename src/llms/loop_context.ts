// Keeps one turn's tool loop inside the model's context. The context engine
// fits the history at the start of a turn, but an agent can then call tools
// many times (searches, file reads, MCP dumps) and every result is re-sent on
// each later call. Before each call, if the request has grown past the loop
// budget, older tool results of the turn are shortened; the newest ones stay
// whole. When a provider still says the prompt is too long, the loop prunes
// harder and retries once.
//
// Providers keep results in different shapes (Anthropic tool_result blocks,
// OpenAI function_call_output items, chat-completions "tool" messages), so
// each passes `slots`: the tool results in order, oldest first, each with its
// text and a way to replace it.
import { estimateTokens } from "./token_estimate";

export type ResultSlot = { text: string; replace(text: string): void };

export type PruneOptions = {
    // Prune when the request is estimated above this many tokens.
    limit: number;
    // Everything else in the request that isn't in `items` (system prompt, tools), in tokens.
    overhead?: number;
    // Force pruning whatever the size (after a context-length error).
    force?: boolean;
};

// Passes, gentlest first; a pass runs only if the request is still too big.
const PASSES = [
    { keepLast: 3, keepChars: 1_500 },
    { keepLast: 1, keepChars: 400 },
    { keepLast: 0, keepChars: 150 },
];

const MARK = "[tool result shortened";

function shorten(text: string, keep: number): string {
    return `${text.slice(0, keep)}\n… ${MARK} to fit the context: ${(text.length - keep).toLocaleString("en-US")} more characters left out. Call the tool again if you need the rest.]`;
}

// Returns how many results were shortened.
export function pruneToolResults<T>(items: T[], slots: (items: T[]) => ResultSlot[], o: PruneOptions): number {
    const size = () => estimateTokens(items) + (o.overhead ?? 0);
    if (!o.force && size() <= o.limit) return 0;
    let pruned = 0;
    for (const pass of PASSES) {
        const all = slots(items);
        const older = all.slice(0, Math.max(0, all.length - pass.keepLast));
        for (const s of older) {
            // Already shortened at least this much: leave it.
            if (s.text.length <= pass.keepChars * 1.5) continue;
            s.replace(shorten(s.text.includes(MARK) ? s.text.slice(0, s.text.indexOf("\n… " + MARK)) : s.text, pass.keepChars));
            pruned++;
        }
        if (size() <= o.limit) break;
    }
    if (pruned) console.log(`[context] shortened ${pruned} tool result(s) in a long tool loop (now ~${size().toLocaleString("en-US")} tokens)`);
    return pruned;
}

// "tool" messages in a chat-completions message list (OpenAI-compatible services, DeepSeek), oldest first.
export function chatResultSlots(history: any[]): ResultSlot[] {
    const slots: ResultSlot[] = [];
    history.forEach((m, i) => {
        if (m?.role !== "tool" || typeof m.content !== "string") return;
        slots.push({ text: m.content, replace: (t) => { history[i] = { ...m, content: t }; } });
    });
    return slots;
}

// The provider's "your prompt is too long" errors, whatever their wording.
const OVERFLOW = /prompt is too long|context[ _-]?length|context window|maximum context|too many tokens|input is too long|exceeds? the (model'?s? )?(maximum|max|context)|reduce the length|request too large/i;

export function isContextOverflow(err: unknown): boolean {
    const e = err as { message?: unknown; status?: unknown; code?: unknown; error?: { message?: unknown; code?: unknown } } | null;
    const text = [e?.message, e?.code, e?.error?.message, e?.error?.code, typeof err === "string" ? err : ""].filter(Boolean).join(" ");
    if (/rate limit|per minute|TPM|RPM/i.test(text)) return false; // a rate limit, not the context
    return OVERFLOW.test(text) || /context_length_exceeded|string_above_max_length/.test(text);
}

export const OVERFLOW_MESSAGE =
    "This conversation has grown too long for the model, even after shortening older tool results. Start a new chat, or pick a model with a larger context window.";
