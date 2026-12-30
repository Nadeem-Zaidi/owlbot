import { ChatRunOptions, ILLM, SummarizeContext, SummarizeOptions, ToolSource } from "../interfaces/illm";
import { ToolLoopGuard } from "./tool_loop_guard";
import { runToolCalls, ToolCallRequest, runToolset } from "./tool_runner";
import { ContentPart, FileInput, ImageBase64Content, ImageUrlContent, LLMMessage, TextContent, Tool } from "../types/llm_message";
import { LLMResponse } from "../types/llm_response";
import { LLMConfig } from "../types/lmconfig";
import { LLMTool } from "../tools/tool_registry";
import { IDatabaseAdapter } from "../database/idatabaseadapter";
import { MessageService } from "../service/message_service";
import { contextEngine } from "../core/context";
import { estimatedUsage, usageIncrement } from "./usage_tracking";
import { chatResultSlots, isContextOverflow, OVERFLOW_MESSAGE, pruneToolResults } from "./loop_context";
import { configuredHistoryTokens, loopBudget } from "../core/context/budget";
import { estimateTokens as estimateRequestTokens } from "./token_estimate";
import { TokenCounts } from "../repository/usage_repository";
import { assertPublicUrl, publicFetch } from "../service/agents/url_guard";
import { DEFAULT_TITLE, TITLE_MAX_TOKENS, TITLE_PROMPT, cleanTitle, finalTitle, needsTitle, titleTranscript, userTextOf } from "./title_policy";

// Any service that speaks OpenAI's Chat Completions API: OpenRouter, Groq,
// DeepSeek, Mistral, Together, Fireworks, a local Ollama / LM Studio, …
// Used for users' own keys (BYOK). Supports streaming, tool calls (the
// knowledge base search, agent functions) and images; OpenAI-only extras
// like the hosted code interpreter aren't available here.

type ChatMessage =
    | { role: "system"; content: string }
    | { role: "user"; content: string | Array<Record<string, unknown>> }
    | { role: "assistant"; content: string | null; tool_calls?: WireToolCall[] }
    | { role: "tool"; tool_call_id: string; content: string };

// extra_content: provider data that must go back with the call unchanged
// (Gemini 3 puts its "thought signature" there; the next request fails without it).
type WireToolCall = { id: string; type: "function"; function: { name: string; arguments: string }; extra_content?: unknown };

const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

export class ProviderHttpError extends Error {
    constructor(public status: number, message: string) {
        super(message);
    }
}

export class OpenAICompatibleProvider implements ILLM {
    private readonly RAG_TOOL_NAME = "search_knowledge_base";
    private readonly baseUrl: string;

    constructor(
        private apiKey: string,
        baseUrl: string,
        private config: LLMConfig,
        private messageService: MessageService,
        private tools: LLMTool,
        // Shown in usage reports, e.g. "openrouter" / "groq".
        private providerName = "openai_compatible",
    ) {
        this.baseUrl = baseUrl.replace(/\/+$/, "");
    }

    supportsTools(): boolean { return true; }
    getProvider(): string { return this.providerName; }
    getModel(): string { return this.config.model; }
    getModels(): string[] { return this.config.models ?? [this.config.model]; }
    chat(_m: LLMMessage[], _t?: Tool[]): Promise<LLMResponse> { throw new Error("Method not implemented."); }

    summarize(system: string, text: string, _ctx?: SummarizeContext, opts?: SummarizeOptions) {
        return this.summarizeText(system, text, opts?.model || this.config.model, opts?.maxTokens);
    }

    async summarizeChat(transcript: string): Promise<string> {
        return cleanTitle((await this.generateTitle(transcript)).raw) ?? DEFAULT_TITLE;
    }

    private headers(): Record<string, string> {
        return {
            "Content-Type": "application/json",
            ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
            // OpenRouter uses these to attribute traffic; other services ignore them.
            "X-Title": "Gluon",
            ...(process.env.WEB_APP_URL ? { "HTTP-Referer": process.env.WEB_APP_URL } : {}),
        };
    }

    // ── history → Chat Completions messages ──
    private fromInput(messages: LLMMessage[]): ChatMessage[] {
        const out: ChatMessage[] = [];
        const callIds = new Set(messages.filter((m) => m.role === "tool_call").map((m) => m.tool_call_id));
        const outputIds = new Set(messages.filter((m) => m.role === "tool_call_output").map((m) => m.tool_call_id));
        const system: string[] = [];

        for (const m of messages) {
            switch (m.role) {
                case "system":
                    system.push(...textParts(m.content));
                    break;
                case "user": {
                    const parts = this.userParts(m.content);
                    if (parts.length) out.push({ role: "user", content: parts });
                    break;
                }
                case "assistant": {
                    const text = textParts(m.content).join("");
                    if (text) out.push({ role: "assistant", content: text });
                    break;
                }
                case "tool_call": {
                    // A call without its result (or vice-versa) is rejected — skip half pairs.
                    if (!m.tool_call_id || !outputIds.has(m.tool_call_id)) break;
                    const args = typeof m.arguments === "string" ? m.arguments : JSON.stringify(m.arguments ?? {});
                    const call: WireToolCall = { id: m.tool_call_id, type: "function", function: { name: m.name ?? "", arguments: args } };
                    const last = out[out.length - 1];
                    // Parallel calls replay as one assistant message.
                    if (last && last.role === "assistant" && last.tool_calls && !last.content) last.tool_calls.push(call);
                    else out.push({ role: "assistant", content: null, tool_calls: [call] });
                    break;
                }
                case "tool_call_output": {
                    if (!m.tool_call_id || !callIds.has(m.tool_call_id)) break;
                    out.push({ role: "tool", tool_call_id: m.tool_call_id, content: typeof m.output === "string" ? m.output : JSON.stringify(m.output ?? "") });
                    break;
                }
            }
        }
        return system.length ? [{ role: "system", content: system.join("\n\n") }, ...out] : out;
    }

    private userParts(content: LLMMessage["content"]): Array<Record<string, unknown>> {
        if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
        if (!Array.isArray(content)) return [];
        return (content as ContentPart[]).map((part): Record<string, unknown> => {
            switch (part.type) {
                case "text":
                case "input_text":
                    return { type: "text", text: (part as TextContent).text };
                case "input_base64_image": {
                    const img = part as ImageBase64Content;
                    return { type: "image_url", image_url: { url: `data:${img.source.media_type};base64,${img.source.data}` } };
                }
                case "input_url_image":
                    return { type: "image_url", image_url: { url: (part as ImageUrlContent).image_url.url } };
                case "input_file": {
                    const f = part as FileInput;
                    const name = f.fileName ?? f.file_id ?? "file";
                    // Document text (Word, Excel, …) is already added as a text part upstream.
                    return { type: "text", text: `[Attached file: ${name}${f.fileUrl ? ` (${f.fileUrl})` : ""}]` };
                }
                default:
                    return { type: "text", text: `[${part.type}]` };
            }
        });
    }

    private toolDefinitions(toolset: ToolSource) {
        // Gemini's OpenAI layer rejects some JSON-schema keywords (MCP tools
        // often include them), which would fail the whole request.
        const clean = this.providerName === "gemini" ? stripSchemaKeywords : (p: unknown) => p;
        return toolset.getAll().map((def) => ({
            type: "function" as const,
            function: { name: def.name, description: def.description, parameters: clean(def.parameters) },
        }));
    }

    // ── one streamed completion ──
    // Yields text deltas as they arrive; returns the full turn at the end.
    private async *streamOnce(body: Record<string, unknown>, signal: AbortSignal): AsyncGenerator<
        { delta: string; written?: number },
        { text: string; toolCalls: WireToolCall[]; finishReason: string | null; usage: TokenCounts | null; model: string | null; cost?: number }
    > {
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const res = await publicFetch(`${this.baseUrl}/chat/completions`, {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify(body),
            signal: AbortSignal.any([signal, timeout]),
        });
        if (!res.ok || !res.body) {
            const detail = await res.text().catch(() => "");
            throw new ProviderHttpError(res.status, errorMessage(res.status, detail));
        }

        let text = "";
        let finishReason: string | null = null;
        let usage: TokenCounts | null = null;
        let model: string | null = null;
        let cost: number | undefined;
        const calls = new Map<number, WireToolCall>();
        const decoder = new TextDecoder();
        let buffer = "";

        const reader = res.body.getReader();
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let nl: number;
                while ((nl = buffer.indexOf("\n")) >= 0) {
                    const line = buffer.slice(0, nl).trim();
                    buffer = buffer.slice(nl + 1);
                    if (!line.startsWith("data:")) continue;
                    const data = line.slice(5).trim();
                    if (!data || data === "[DONE]") continue;
                    let evt: any;
                    try { evt = JSON.parse(data); } catch { continue; }
                    if (evt.error) throw new ProviderHttpError(500, String(evt.error.message ?? evt.error));
                    if (evt.model) model = evt.model;
                    if (evt.usage) {
                        usage = toCounts(evt.usage);
                        // OpenRouter reports what the call cost (USD).
                        if (typeof evt.usage.cost === "number") cost = evt.usage.cost;
                    }
                    const choice = evt.choices?.[0];
                    if (!choice) continue;
                    const delta = choice.delta ?? {};
                    // Reasoning ("reasoning_content" on DeepSeek, "reasoning" on OpenRouter) is billed output too.
                    const reasoning = delta.reasoning_content ?? delta.reasoning;
                    if (typeof reasoning === "string" && reasoning) yield { delta: "", written: reasoning.length };
                    if (typeof delta.content === "string" && delta.content) {
                        text += delta.content;
                        yield { delta: delta.content };
                    }
                    for (const tc of delta.tool_calls ?? []) {
                        const idx = typeof tc.index === "number" ? tc.index : calls.size;
                        const cur = calls.get(idx) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
                        if (tc.id) cur.id = tc.id;
                        if (tc.function?.name) cur.function.name += tc.function.name;
                        if (tc.function?.arguments) { cur.function.arguments += tc.function.arguments; yield { delta: "", written: tc.function.arguments.length }; }
                        if (tc.extra_content) cur.extra_content = tc.extra_content;
                        calls.set(idx, cur);
                    }
                    if (choice.finish_reason) finishReason = choice.finish_reason;
                }
            }
        } finally {
            reader.releaseLock();
        }
        const toolCalls = [...calls.values()].filter((c) => c.function.name).map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
        return { text, toolCalls, finishReason, usage, model, cost };
    }

    async *chatStream(messages: LLMMessage[], userId: string, sessionId: string, _apiKey: string, signal: AbortSignal, model?: string, run?: ChatRunOptions): AsyncGenerator<LLMMessage, void, unknown> {
        const activeModel = model ?? this.config.model;
        const toolset: ToolSource = runToolset(run?.tools ?? this.tools, run);

        // Re-checked on every request: a hostname could start resolving to a
        // private address after the key was saved.
        try {
            await assertPublicUrl(this.baseUrl);
        } catch (err) {
            yield errorChunk("blocked_url", err instanceof Error ? err.message : "That address isn't allowed.");
            return;
        }

        await this.messageService.runTransaction(sessionId, messages);
        const stored = await this.messageService.loadMessages(sessionId);
        // The context engine picks what part of the stored history is sent
        // (recent messages + a summary of older ones); everything stays stored.
        const context = await contextEngine().assemble(stored, {
            sessionId, userId, skillScope: run?.skillScope, model: activeModel, summarize: (system, text) => this.summarizeText(system, text, activeModel),
        });
        for (const u of context.usage) yield usageIncrement(u.usage, u.model, "compaction");
        // The chat shows "Earlier messages summarized".
        if (context.compacted) yield { type: "context_compacted", auto: true } as unknown as LLMMessage;
        const history = this.fromInput(context.messages);
        if (run?.systemPrompt) {
            if (history[0]?.role === "system") history[0] = { role: "system", content: `${run.systemPrompt}\n\n${history[0].content}` };
            else history.unshift({ role: "system", content: run.systemPrompt });
        }
        let tools = this.toolDefinitions(toolset);
        const isFirstExchange = await needsTitle(this.messageService, sessionId, userId, stored);
        let titleDone = false;
        const sources = new Set<string>();
        let includeUsage = true;
        let sendMaxTokens = true;

        // Ends runaway tool use with one final, tool-less answer.
        const guard = new ToolLoopGuard(run?.limits);
        let wrapUpSent = false;
        // This turn's tool loop must stay inside the model's context (loop_context.ts).
        const loopLimit = loopBudget(activeModel, configuredHistoryTokens());
        let overflowRetried = false;

        for (;;) {
            if (signal.aborted) {
                yield { type: "cancelled", content: [{ type: "aborted", text: "Request cancelled." }] };
                return;
            }
            if (guard.shouldWrapUp) {
                if (wrapUpSent) {
                    yield { content: "", isDone: true, sources: sources.size ? [...sources] : undefined };
                    return;
                }
                wrapUpSent = true;
                history.push({ role: "system", content: guard.wrapUpInstruction() });
            }
            pruneToolResults(history, chatResultSlots, { limit: loopLimit, overhead: estimateRequestTokens({ tools }) });
            const body: Record<string, unknown> = {
                model: activeModel,
                messages: history,
                stream: true,
                ...(sendMaxTokens ? { max_tokens: this.config.maxTokens } : {}),
                ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
                ...(tools.length ? { tools } : {}),
                ...(wrapUpSent && tools.length ? { tool_choice: "none" } : {}),
            };

            let turn: { text: string; toolCalls: WireToolCall[]; finishReason: string | null; usage: TokenCounts | null; model: string | null; cost?: number };
            let streamed = "";
            // Everything the model wrote this call (answer, reasoning, tool arguments), for estimates.
            let written = 0;
            try {
                const gen = this.streamOnce(body, signal);
                while (true) {
                    const step = await gen.next();
                    if (step.done) { turn = step.value; break; }
                    written += step.value.written ?? step.value.delta.length;
                    if (!step.value.delta) continue;
                    streamed += step.value.delta;
                    yield { type: "message", role: "assistant", content: [{ type: "text", text: step.value.delta }] as ContentPart[] };
                }
            } catch (err) {
                // Some services reject parts of the request: retry once without them.
                // Prompt too long: shorten this turn's tool results harder and try once more.
                if (err instanceof ProviderHttpError && (err.status === 400 || err.status === 413) && !written && isContextOverflow(err)) {
                    if (!overflowRetried && pruneToolResults(history, chatResultSlots, { limit: loopLimit * 0.6, overhead: estimateRequestTokens({ tools }), force: true }) > 0) {
                        overflowRetried = true;
                        continue;
                    }
                    yield errorChunk("context_overflow", OVERFLOW_MESSAGE);
                    return;
                }
                if (err instanceof ProviderHttpError && err.status === 400 && !streamed) {
                    const m = err.message.toLowerCase();
                    if (includeUsage && m.includes("stream_options")) { includeUsage = false; continue; }
                    if (sendMaxTokens && /max_tokens|max_completion_tokens|maximum.*tokens/.test(m)) { sendMaxTokens = false; continue; }
                    if (tools.length && /tool|function/.test(m)) {
                        tools = [];
                        continue;
                    }
                }
                // Stopped, or broke while the model was writing: that was still billed.
                if (signal.aborted || written > 0) yield estimatedUsage(body, written, activeModel);
                if (signal.aborted) {
                    if (streamed) await this.savePartial(sessionId, streamed, activeModel);
                    yield { type: "cancelled", content: [{ type: "aborted", text: "Request cancelled." }] };
                    return;
                }
                yield toErrorChunk(err);
                return;
            }

            if (turn.usage) {
                guard.addTokens(turn.usage.input_tokens + turn.usage.output_tokens);
                const inc = usageIncrement(turn.usage, turn.model ?? activeModel);
                yield (turn.cost !== undefined ? { ...inc, cost_usd: turn.cost } : inc) as LLMMessage;
            } else {
                // The service sent no usage (some don't support it, or it rejected
                // stream_options): bill an estimate rather than nothing.
                const inc = estimatedUsage(body, written, turn.model ?? activeModel) as unknown as { usage: TokenCounts };
                guard.addTokens(inc.usage.input_tokens + inc.usage.output_tokens);
                yield inc as unknown as LLMMessage;
            }

            if (turn.text) {
                await this.messageService.createLLMMessage(sessionId, {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: turn.text }],
                    sources: sources.size ? [...sources] : undefined,
                    metadata: { provider: this.providerName, model: turn.model ?? activeModel },
                });
                if (isFirstExchange && !titleDone) {
                    titleDone = true;
                    const first = userTextOf(messages);
                    const t = await this.generateTitle(titleTranscript(first, turn.text), activeModel);
                    if (t.usage) yield usageIncrement(t.usage, activeModel, "title");
                    const title = finalTitle(t.raw, first);
                    await this.messageService.updateTitle(sessionId, userId, title);
                    yield { type: "session_title", content: title };
                }
            }

            if (!turn.toolCalls.length) {
                if (turn.finishReason === "length") {
                    yield errorChunk("max_tokens", turn.text
                        ? "Response was cut off (max_tokens reached)."
                        : "The model used its whole output limit thinking and wrote no answer. Try again, or ask for a shorter answer.");
                }
                yield { content: "", isDone: true, sources: sources.size ? [...sources] : undefined };
                return;
            }

            history.push({ role: "assistant", content: turn.text || null, tool_calls: turn.toolCalls });
            const db = await this.messageService.rawDb() as unknown as IDatabaseAdapter;
            const calls: LLMMessage[] = [];
            const outputs: LLMMessage[] = [];

            // Parallel tools in this turn (e.g. several helper agents) run at the same time.
            const requests: ToolCallRequest[] = turn.toolCalls.map((call) => {
                let args: Record<string, any> = {};
                try { args = call.function.arguments ? JSON.parse(call.function.arguments) : {}; } catch { args = {}; }
                return { name: call.function.name, args };
            });
            for (const [k, call] of turn.toolCalls.entries()) {
                yield { id: call.id, name: call.function.name, type: "function_call", tool_call_id: call.id } as LLMMessage;
                yield { type: "function_call_arguments", tool_call_id: call.id, arguments: JSON.stringify(requests[k].args) } as unknown as LLMMessage;
            }
            const outcomes = yield* runToolCalls(toolset, requests, { db, userId, sessionId, kbScope: run?.kbScope }, signal);

            for (const [k, call] of turn.toolCalls.entries()) {
                const args = requests[k].args;
                const outcome = outcomes[k];
                let result: string;
                try {
                    if (!outcome.ok) throw outcome.error;
                    const output = outcome.value;
                    result = typeof output === "string" ? output : JSON.stringify(output);
                    yield { type: "function_call_output", tool_call_id: call.id, output: result } as LLMMessage;
                    guard.record(call.function.name, result);
                    if (call.function.name === this.RAG_TOOL_NAME) {
                        for (const s of extractSources(output)) sources.add(s);
                        if (sources.size) yield { type: "sources", tool_call_id: call.id, sources: [...sources] } as unknown as LLMMessage;
                    }
                } catch (toolErr) {
                    result = JSON.stringify({ error: true, message: toolErr instanceof Error ? toolErr.message : String(toolErr), hint: "Tool execution failed. Do not retry with the same arguments." });
                    yield { type: "function_call_output", tool_call_id: call.id, error: result } as LLMMessage;
                    guard.record(call.function.name, result, true);
                }
                calls.push({ role: "tool_call", type: "tool_call", tool_call_id: call.id, name: call.function.name, arguments: args });
                outputs.push({ role: "tool_call_output", type: "tool_call_output", tool_call_id: call.id, output: result });
                history.push({ role: "tool", tool_call_id: call.id, content: result });
            }
            try {
                await this.messageService.runTransaction(sessionId, [...calls, ...outputs]);
            } catch (dbErr) {
                yield errorChunk("error", `Couldn't save the tool result: ${dbErr instanceof Error ? dbErr.message : dbErr}`);
                return;
            }
            guard.endRound();
        }
    }

    // One-shot completion for the context engine's summaries. Uses the chat's
    // model: a user's key may only allow the models they listed.
    private async summarizeText(system: string, text: string, model: string, maxTokens = 6000): Promise<{ text: string; usage?: TokenCounts; model?: string }> {
        const res = await publicFetch(`${this.baseUrl}/chat/completions`, {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: "system", content: system }, { role: "user", content: text }] }),
            signal: AbortSignal.timeout(90_000),
        });
        if (!res.ok) throw new Error(`summary request failed (${res.status})`);
        const json: any = await res.json();
        return { text: String(json.choices?.[0]?.message?.content ?? ""), usage: json.usage ? toCounts(json.usage) : undefined, model: json.model ?? model };
    }

    // The model's raw answer (cleaned up by the caller), or null on failure.
    private async generateTitle(transcript: string, model = this.config.model): Promise<{ raw: string | null; usage?: TokenCounts }> {
        try {
            const res = await publicFetch(`${this.baseUrl}/chat/completions`, {
                method: "POST",
                headers: this.headers(),
                body: JSON.stringify({ model, max_tokens: TITLE_MAX_TOKENS, messages: [{ role: "system", content: TITLE_PROMPT }, { role: "user", content: transcript }] }),
                signal: AbortSignal.timeout(30_000),
            });
            if (!res.ok) {
                console.warn(`[title] ${this.providerName} title request failed (${res.status})`);
                return { raw: null };
            }
            const json: any = await res.json();
            const choice = json.choices?.[0];
            if (!choice?.message?.content && choice?.finish_reason === "length") console.warn(`[title] ${this.providerName}/${model} used its whole limit thinking; no title`);
            return { raw: choice?.message?.content ?? null, usage: json.usage ? toCounts(json.usage) : undefined };
        } catch (err) {
            console.warn(`[title] ${this.providerName} title request failed: ${err instanceof Error ? err.message : err}`);
            return { raw: null };
        }
    }

    private async savePartial(sessionId: string, text: string, model: string) {
        try {
            await this.messageService.createLLMMessage(sessionId, {
                type: "message", role: "assistant", content: [{ type: "output_text", text }],
                metadata: { provider: this.providerName, model, cancelled: true },
            });
        } catch (err) {
            console.error("[OpenAICompatibleProvider] failed to save partial reply:", err);
        }
    }
}

// ── helpers ──

function textParts(content: LLMMessage["content"]): string[] {
    if (typeof content === "string") return content ? [content] : [];
    if (!Array.isArray(content)) return [];
    return (content as ContentPart[])
        .filter((p) => ["text", "output_text", "input_text"].includes(p.type) && typeof (p as TextContent).text === "string")
        .map((p) => (p as TextContent).text);
}

function toCounts(u: any): TokenCounts {
    const cached = Number(u?.prompt_tokens_details?.cached_tokens ?? u?.prompt_cache_hit_tokens ?? 0) || 0;
    const prompt = Number(u?.prompt_tokens ?? 0) || 0;
    return {
        input_tokens: Math.max(0, prompt - cached),
        output_tokens: Number(u?.completion_tokens ?? 0) || 0,
        cache_read_tokens: cached,
        cache_write_tokens: 0,
    };
}

function extractSources(output: unknown): string[] {
    try {
        const parsed = typeof output === "string" ? JSON.parse(output) : output;
        const results = Array.isArray(parsed) ? parsed : Array.isArray((parsed as any)?.results) ? (parsed as any).results : [];
        return [...new Set<string>(results.map((r: any) => r?.source_file).filter((f: unknown): f is string => typeof f === "string" && !!f))];
    } catch {
        return [];
    }
}

const errorChunk = (code: string, message: string): LLMMessage => ({ type: "error", code, message, content: [{ type: code, text: message }] });

// Human-readable message from a provider's HTTP error (never includes the key).
export function errorMessage(status: number, body: string): string {
    let detail = "";
    try {
        const j = JSON.parse(body);
        detail = String(j?.error?.message ?? j?.message ?? j?.detail ?? "");
    } catch {
        detail = body.slice(0, 200);
    }
    if (status === 401 || status === 403) return `The provider rejected this API key (${status}).${detail ? ` ${detail}` : ""}`;
    if (status === 404) return `Not found at this address (404) — check the base URL and model name.${detail ? ` ${detail}` : ""}`;
    if (status === 429) return `Rate limit or quota reached on your provider account.${detail ? ` ${detail}` : ""}`;
    return `${status}: ${detail || "request failed"}`;
}

function toErrorChunk(err: unknown): LLMMessage {
    if (err instanceof ProviderHttpError) {
        const code = err.status === 401 || err.status === 403 ? "auth" : err.status === 429 ? "rate_limit" : err.status >= 500 ? "server" : "error";
        return errorChunk(code, err.message);
    }
    if (err instanceof Error && (err.name === "TimeoutError")) return errorChunk("timeout", "The provider took too long to answer.");
    console.error("[OpenAICompatibleProvider] request failed:", err);
    return errorChunk("network", "Couldn't reach the provider. Check the base URL.");
}

// Removes JSON-schema keywords Gemini's OpenAI-compatible API refuses, at
// any depth, keeping the rest of the schema as is.
const GEMINI_UNSUPPORTED = new Set(["$schema", "$id", "$ref", "$defs", "definitions", "additionalProperties", "patternProperties", "unevaluatedProperties", "const", "examples", "default"]);
export function stripSchemaKeywords(schema: unknown): unknown {
    if (Array.isArray(schema)) return schema.map(stripSchemaKeywords);
    if (!schema || typeof schema !== "object") return schema;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
        if (GEMINI_UNSUPPORTED.has(k)) continue;
        // "properties" maps names → schemas: keep every name, clean each schema.
        out[k] = k === "properties" && v && typeof v === "object" && !Array.isArray(v)
            ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([name, sub]) => [name, stripSchemaKeywords(sub)]))
            : stripSchemaKeywords(v);
    }
    return out;
}
