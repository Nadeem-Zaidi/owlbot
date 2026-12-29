// How much context each request may carry, by model. The configured history
// budget (CONTEXT_HISTORY_TOKENS) is a cost limit; the model's context window
// is a hard limit, and small-window models must stay well inside it.

// Context windows in tokens (checked in order; ids are matched without an
// "org/" prefix, e.g. OpenRouter's "anthropic/claude-opus-5-5").
const WINDOWS: [RegExp, number][] = [
    [/^claude-(fable|mythos|opus-5|sonnet-5|haiku-5|opus-4-[678]|sonnet-4-6)/, 1_000_000],
    [/^claude-/, 200_000],
    [/^gpt-4\.1/, 1_000_000],
    [/^gpt-5/, 400_000],
    [/^o\d/, 200_000],
    [/^gpt-4o|^gpt-4-turbo/, 128_000],
    [/^gemini/, 1_000_000],
    [/deepseek/, 128_000],
    [/qwen|kimi|glm|grok/, 128_000],
    [/llama-3\.[1-3]|llama-4|mistral-(large|medium)|mixtral/, 128_000],
];
// Unknown models: assume a modest window rather than risk overflowing it.
const DEFAULT_WINDOW = 32_000;

export function contextWindow(model: string | null | undefined): number {
    const id = (model ?? "").toLowerCase().split("/").pop() ?? "";
    for (const [re, n] of WINDOWS) if (re.test(id)) return n;
    return DEFAULT_WINDOW;
}

// History (older turns + summary) sent with each request: the configured
// budget, but never more than half the model's window (the rest is for the
// system prompt, tool definitions, this turn's tool results and the answer).
export function historyBudget(model: string | null | undefined, configured: number): number {
    return Math.max(2_000, Math.min(configured, Math.floor(contextWindow(model) * 0.5)));
}

// The whole request inside one turn's tool loop: past this, older tool
// results of the turn are shortened before the next model call. Generous on
// big-window models (a long research turn is legitimate), never past 75% of
// the window.
export function loopBudget(model: string | null | undefined, configuredHistory: number): number {
    const window = contextWindow(model);
    return Math.floor(Math.min(window * 0.75, Math.max(configuredHistory * 4, 100_000)));
}

// The configured history budget (CONTEXT_HISTORY_TOKENS, default 24,000).
export function configuredHistoryTokens(): number {
    const n = Number(process.env.CONTEXT_HISTORY_TOKENS);
    return Number.isFinite(n) && n > 0 ? n : 24_000;
}
