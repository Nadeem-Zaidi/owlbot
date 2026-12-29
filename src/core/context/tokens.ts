import { LLMMessage } from "../../types/llm_message";

// Token estimates without a tokenizer. They decide how much history to send
// and when to compact. Billing uses the provider's reported usage, or
// llms/token_estimate.ts when there is none.
//
// English and code run at about 4 characters per token; Devanagari, Arabic,
// CJK and most other non-Latin scripts at roughly 1–2 characters per token, so
// counting them at 4 made Hindi chats look ~3× smaller than they are and
// overflow before compacting.
const ASCII_CHARS_PER_TOKEN = 4;
const OTHER_CHARS_PER_TOKEN = 1.5;
// An image costs about this much whatever its base64 size.
const IMAGE_TOKENS = 1_500;

export function textTokens(s: string): number {
    if (!s) return 0;
    let other = 0;
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) other++;
    return Math.ceil((s.length - other) / ASCII_CHARS_PER_TOKEN + other / OTHER_CHARS_PER_TOKEN);
}

export function estimateTokens(m: LLMMessage): number {
    let tokens = 0;
    if (Array.isArray(m.content)) {
        for (const part of m.content as any[]) {
            if (part?.type === "input_base64_image" || part?.type === "input_url_image") tokens += IMAGE_TOKENS;
            else if (typeof part?.text === "string") tokens += textTokens(part.text) + 3;
            else tokens += textTokens(JSON.stringify(part ?? ""));
        }
    } else if (typeof m.content === "string") {
        tokens += textTokens(m.content);
    }
    const args: unknown = m.arguments;
    const out: unknown = m.output;
    if (args !== undefined && args !== null) tokens += textTokens(typeof args === "string" ? args : JSON.stringify(args));
    if (out !== undefined && out !== null) tokens += textTokens(typeof out === "string" ? out : JSON.stringify(out));
    return tokens + 4; // per-message overhead
}

export function sumTokens(messages: LLMMessage[]): number {
    return messages.reduce((n, m) => n + estimateTokens(m), 0);
}
