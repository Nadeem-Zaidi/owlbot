import { MessageService } from "../service/message_service";
import { LLMMessage } from "../types/llm_message";

const DEFAULT_TITLES = new Set(["new chat", "new conversation"]);
export const DEFAULT_TITLE = "New Conversation";

// Whether this reply should give the chat a generated title: after the
// user's first message — or, for a chat still on a default title (e.g. one
// whose first reply didn't get a title), after this one. Counting stored
// user messages works for agent chats too, whose history also holds tool
// calls and system context.
export async function needsTitle(messages: MessageService, sessionId: string, userId: string, stored: LLMMessage[]): Promise<boolean> {
    if (stored.filter((m) => m.role === "user").length === 1) return true;
    try {
        const session = await messages.getSession(sessionId, userId);
        return !session.title || DEFAULT_TITLES.has(session.title.trim().toLowerCase());
    } catch {
        return false;
    }
}

// One prompt for every provider.
export const TITLE_PROMPT = `You name conversations. Write a title for the conversation below.

Rules:
- Return only the title: no quotes, no "Title:", no markdown, no explanation.
- 3 to 8 words, Title Case, at most 60 characters.
- Name the main topic or intent; keep technical terms, product names and acronyms.
- Never answer the user or continue the conversation.

Examples:
User: "Can you explain how rotary positional embeddings work?" → Rotary Positional Embeddings Explained
User: "What GPU do I need to run DeepSeek V3?" → DeepSeek V3 GPU Requirements
User: "I want to build an LLM from scratch" → Building an LLM From Scratch`;

// Room for reasoning models (DeepSeek v4, o-series, GPT-5…) to think before
// they answer: their thinking counts toward the limit, and a small one left
// no room for the title (finish "length", empty answer → "New Conversation").
export const TITLE_MAX_TOKENS = 4096;

// The text of the user's message (hidden instructions left out).
export function userTextOf(messages: LLMMessage[]): string {
    const first = messages.find((m) => m.role === "user") ?? messages[0];
    const content = first?.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((p: any) => (p?.type === "text" || p?.type === "input_text") && typeof p.text === "string" && !p.hidden)
        .map((p: any) => p.text)
        .join("\n");
}

// What the title model reads: the user's message and the start of the reply.
// Not the whole conversation: given that, models tend to carry on the chat
// instead of naming it.
export function titleTranscript(userText: string, assistantText: string): string {
    const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);
    return `User: ${cut(userText.trim(), 1500)}\n\nAssistant: ${cut(assistantText.trim(), 1000)}`;
}

// The model's answer as a clean title, or null when it isn't one (empty,
// an answer to the user, a whole sentence).
export function cleanTitle(raw: string | null | undefined): string | null {
    if (!raw) return null;
    const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "");
    const lines = text
        .split("\n")
        .map((l) => l.replace(/^\s*(?:#+|[-*>]|\d+[.)])\s*/, "").trim())
        .map((l) => l.replace(/^\**\s*title\s*\**\s*[:\-–]\s*/i, "").trim())
        .filter((l) => l && !/^\**title\**:?$/i.test(l));
    let t = lines[0] ?? "";
    // "There are three folders in the project:" introduces an answer.
    if (/:\s*$/.test(t)) return null;
    t = t.replace(/^[\s"'`*_“”‘’]+|[\s"'`*_“”‘’]+$/g, "").replace(/\s+/g, " ").replace(/[.:]$/, "").trim();
    if (!t) return null;
    if (t.length > 80 || t.split(" ").length > 12) return null;
    return clip(t, 60);
}

// A title from the user's own words, for when the model gives none.
export function fallbackTitle(userText: string): string {
    const line = userText
        .split("\n")
        .map((l) => l.replace(/[#*`>]/g, "").trim())
        .find((l) => l.length > 0);
    if (!line) return DEFAULT_TITLE;
    const words = line.replace(/\s+/g, " ").split(" ");
    const short = words.slice(0, 8).join(" ");
    const t = clip(short, 60);
    const titled = t.charAt(0).toUpperCase() + t.slice(1);
    return words.length > 8 || short.length > 60 ? `${titled.replace(/[,.;:!?]+$/, "")}…` : titled;
}

// The title to save: the model's, cleaned, else one from the user's words.
export function finalTitle(raw: string | null | undefined, userText: string): string {
    return cleanTitle(raw) ?? fallbackTitle(userText);
}

function clip(s: string, max: number): string {
    if (s.length <= max) return s;
    const cut = s.slice(0, max);
    const at = cut.lastIndexOf(" ");
    return (at > max * 0.5 ? cut.slice(0, at) : cut).replace(/[,.;:!?-]+$/, "");
}
