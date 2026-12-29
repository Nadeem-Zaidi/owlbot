import { LLMMessage } from "../../types/llm_message";
import { sumTokens } from "./tokens";

// Free compaction (no model call), applied to the history before it is
// measured or summarized. Older turns keep what was said and decided, but not
// the bulk that has already done its job:
//   - long tool results (search results, files, MCP dumps) are cut to their start,
//   - long tool-call inputs (e.g. a whole file written) become a short preview,
//   - images aren't re-sent (each costs ~1,500 tokens on every request),
//   - long attached documents are cut to their start.
// The newest turns stay exactly as they were, so the model still sees the
// details of what it's working on now. Tool calls and their results keep their
// ids and pairing, so every provider accepts the shortened history.

export type MicrocompactOptions = {
    // The newest user turns kept untouched (the current one included).
    keepTurns?: number;
    // Tool results longer than this are cut to keepToolChars.
    maxToolChars?: number;
    keepToolChars?: number;
    // Tool-call inputs (arguments) longer than this become a preview.
    maxArgChars?: number;
    // Attached document text longer than this is cut to keepDocChars.
    maxDocChars?: number;
    keepDocChars?: number;
};

const DEFAULTS: Required<MicrocompactOptions> = {
    keepTurns: 2,
    maxToolChars: 2_000,
    keepToolChars: 700,
    maxArgChars: 3_000,
    maxDocChars: 4_000,
    keepDocChars: 1_500,
};

const cut = (s: string, keep: number, what: string) =>
    `${s.slice(0, keep)}\n… [${(s.length - keep).toLocaleString("en-US")} more characters of this ${what} left out to save space. Ask again or re-run the tool if you need them.]`;

const isImage = (p: any) => p?.type === "input_base64_image" || p?.type === "input_url_image";

// Index of the first message of the `keepTurns`-th newest user turn (0 when there are fewer turns).
function recentStart(msgs: LLMMessage[], keepTurns: number): number {
    let seen = 0;
    for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === "user" && ++seen >= keepTurns) return i;
    }
    return 0;
}

export function microcompact(msgs: LLMMessage[], options: MicrocompactOptions = {}): { messages: LLMMessage[]; savedTokens: number } {
    const o = { ...DEFAULTS, ...options };
    const until = recentStart(msgs, o.keepTurns);
    if (until <= 0) return { messages: msgs, savedTokens: 0 };

    let changed = false;
    const out = msgs.map((m, i) => {
        if (i >= until) return m;
        const next = shorten(m, o);
        if (next !== m) changed = true;
        return next;
    });
    if (!changed) return { messages: msgs, savedTokens: 0 };
    return { messages: out, savedTokens: Math.max(0, sumTokens(msgs.slice(0, until)) - sumTokens(out.slice(0, until))) };
}

function shorten(m: LLMMessage, o: Required<MicrocompactOptions>): LLMMessage {
    if (m.role === "tool_call_output") {
        const raw = m.output;
        const text = typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : JSON.stringify(raw);
        if (text.length <= o.maxToolChars) return m;
        return { ...m, output: cut(text, o.keepToolChars, "tool result") } as LLMMessage;
    }
    if (m.role === "tool_call") {
        const raw = m.arguments;
        const text = typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : JSON.stringify(raw);
        if (text.length <= o.maxArgChars) return m;
        // Still valid JSON: providers send tool inputs as objects.
        const preview = JSON.stringify({ _shortened: `${text.length.toLocaleString("en-US")} characters; start: ${text.slice(0, 300)}` });
        return { ...m, arguments: typeof raw === "string" ? preview : JSON.parse(preview) } as LLMMessage;
    }
    if ((m.role === "user" || m.role === "assistant") && Array.isArray(m.content)) {
        let touched = false;
        const content = (m.content as any[]).map((p) => {
            if (isImage(p)) {
                touched = true;
                return { type: "text", text: "[An image was shared here earlier. It isn't sent again; ask the user to re-share it if you need to look at it.]" };
            }
            if (p && typeof p.text === "string" && p.documentName && p.text.length > o.maxDocChars) {
                touched = true;
                return { ...p, text: cut(p.text, o.keepDocChars, `document "${p.documentName}"`) };
            }
            return p;
        });
        return touched ? ({ ...m, content } as LLMMessage) : m;
    }
    return m;
}
