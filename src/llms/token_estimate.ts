// Token estimates for the few cases where a provider bills a call but doesn't
// report its usage: the user pressed Stop, the stream broke after the model
// had started writing, or an OpenAI-compatible service sent no usage at all.
// Everything else is billed from the provider's own numbers.
//
// The estimate walks the request body instead of measuring its JSON: JSON
// escaping and field names inflate the length, and a base64 image (often
// 1 MB+) is billed by the provider as roughly a fixed number of tokens, not
// by its size. Counting `JSON.stringify(body).length / 4` billed a stopped
// reply with one photo as ~300,000 tokens.

import { textTokens } from "../core/context/tokens";

// What providers charge for one image of typical chat size (~1,000–1,600 tokens).
export const IMAGE_TOKENS = 1_500;
// Per message / tool definition: role markers and separators.
const PER_OBJECT_TOKENS = 3;

const BASE64_BLOB = /^[A-Za-z0-9+/=\r\n]+$/;
const isBlob = (s: string) =>
    (s.startsWith("data:") && s.includes(";base64,")) || (s.length > 2_000 && !/\s/.test(s.slice(0, 2_000)) && BASE64_BLOB.test(s.slice(0, 2_000)));

// Fields that carry no text the model reads.
const SKIP_KEYS = new Set(["type", "role", "id", "tool_call_id", "call_id", "media_type", "cache_control", "model", "stream", "stream_options", "max_tokens", "max_output_tokens", "tool_choice", "signature"]);

const JSON_FIELDS = new Set(["parameters", "input_schema", "arguments", "input"]);

export function estimateTokens(value: unknown): number {
    let text = 0;
    let fixed = 0;
    const walk = (v: unknown, key?: string, depth = 0) => {
        if (depth > 40 || v === null || v === undefined) return;
        if (typeof v === "string") {
            if (key && SKIP_KEYS.has(key)) return;
            if (isBlob(v)) fixed += IMAGE_TOKENS;
            else text += textTokens(v);
        } else if (typeof v === "number" || typeof v === "boolean") {
            if (!key || !SKIP_KEYS.has(key)) text += textTokens(String(v));
        } else if (Array.isArray(v)) {
            for (const x of v) walk(x, undefined, depth + 1);
        } else if (typeof v === "object") {
            const o = v as Record<string, unknown>;
            // Messages, content parts and tool definitions each add a little framing.
            if ("role" in o || "type" in o || "name" in o) fixed += PER_OBJECT_TOKENS;
            for (const [k, x] of Object.entries(o)) {
                // Tool schemas and tool-call inputs are sent as JSON, so their keys count too.
                // (Not an array `input`: that's the OpenAI Responses message list.)
                if (JSON_FIELDS.has(k) && x && typeof x === "object" && !Array.isArray(x)) text += textTokens(JSON.stringify(x));
                else walk(x, k, depth + 1);
            }
        }
    };
    walk(value);
    return text + fixed;
}
