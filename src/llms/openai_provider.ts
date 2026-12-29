import OpenAI from "openai";
import { containerFileUrl, isContainerFileId, isContainerId } from "../core/code_interpreter/container_files";
import { ToolLoopGuard } from "./tool_loop_guard";
import { runToolCalls, ToolCallRequest, runToolset } from "./tool_runner";
import type { ResponseFunctionToolCall, ResponseInputFile, ResponseInputImage, ResponseInputItem, ResponseInputText, ResponseOutputText } from "openai/resources/responses/responses";
import { ChatRunOptions, ILLM, SummarizeContext, SummarizeOptions, ToolSource } from "../interfaces/illm";
import { ContentPart, FileInput, ImageBase64Content, ImageUrlContent, LLMMessage, TextContent, Tool, ToolCall } from "../types/llm_message";
import { LLMResponse } from "../types/llm_response";
import { LLMConfig } from "../types/lmconfig";
import { LLMTool } from "../tools/tool_registry";
import { IDatabaseAdapter } from "../database/idatabaseadapter";
import { MessageService } from "../service/message_service";
import { IFileStore } from "../interfaces/ifilestore";
import { contextEngine } from "../core/context";
import { estimatedUsage, feeIncrement, usageIncrement, WEB_SEARCH_USD } from "./usage_tracking";
import { isContextOverflow, OVERFLOW_MESSAGE, pruneToolResults, ResultSlot } from "./loop_context";
import { configuredHistoryTokens, loopBudget } from "../core/context/budget";
import { estimateTokens as estimateRequestTokens } from "./token_estimate";
import { TokenCounts } from "../repository/usage_repository";
import { needsTitle } from "./title_policy";



export class OpenAIProvider implements ILLM {
    private client: OpenAI;
    private config: LLMConfig;
    private messageService: MessageService;
    private readonly fileStore?: IFileStore;
    private readonly CODE_INTERPRETER_FILE_URL_TTL_SECONDS = 7 * 24 * 60 * 60;
    private abortController: AbortController | null = null;
    private readonly baseUrl = "https://api.openai.com/v1/responses";
    private tools: LLMTool
    private readonly RAG_TOOL_NAME = "search_knowledge_base";
    private readonly enableCodeInterpreter = (process.env.ENABLE_CODE_INTERPRETER ?? "true") !== "false";
    private readonly codeInterpreterMemory = process.env.CODE_INTERPRETER_MEMORY;
    private readonly enableDeepwikiMcp = (process.env.ENABLE_DEEPWIKI_MCP ?? "false") === "true";
    private readonly CONTAINER_REUSE_WINDOW_MS = 19 * 60 * 1000;



    constructor(apiKey: string, config: LLMConfig, messageService: MessageService, tools: LLMTool, fileStore?: IFileStore) {
        this.config = config;
        this.client = new OpenAI({ apiKey });
        this.messageService = messageService;
        this.tools = tools
        this.fileStore = fileStore;
    }

    supportsTools(): boolean {
        return true;
    }

    private fromInput(messages: LLMMessage[]): ResponseInputItem[] {
        return messages.map((m): ResponseInputItem => {
            switch (m.role) {
                case "user":
                    return {
                        type: "message",
                        role: "user",
                        content: (m.content as ContentPart[]).map((msg) => {
                            switch (msg.type) {
                                case "text":
                                    return {
                                        type: "input_text",
                                        text: (msg as TextContent).text
                                    } as ResponseInputText;

                                case "input_file": {
                                    // OpenAI reads PDFs from a URL; other documents reach the
                                    // model as their extracted text (attachment_text.ts).
                                    const file = msg as FileInput;
                                    const name = file.fileName ?? "file";
                                    if ((file.fileExtension ?? name).toLowerCase().endsWith("pdf") && file.fileUrl) {
                                        return { type: "input_file", file_url: file.fileUrl } as ResponseInputFile;
                                    }
                                    return { type: "input_text", text: `[Attached file: ${name}]` } as ResponseInputText;
                                }

                                case "input_base64_image":
                                    return {
                                        type: "input_image",
                                        image_url: `data:${(msg as ImageBase64Content).source.media_type};base64,${(msg as ImageBase64Content).source.data}`,
                                        detail: "auto"
                                    } as ResponseInputImage;

                                case "input_url_image":
                                    return {
                                        type: "input_image",
                                        image_url: (msg as ImageUrlContent).image_url.url,
                                        detail: "auto"
                                    } as ResponseInputImage;

                                default:
                                    throw new Error(
                                        `Unsupported content type: ${msg.type}`
                                    );
                            }
                        })
                    };

                case "assistant": {
                    const assistantParts = (m.content as ContentPart[]).filter((msg) => msg.type !== "code_interpreter");
                    const partsToSend = assistantParts.length ? assistantParts : [{ type: "output_text", text: "" } as TextContent];
                    return {
                        type: "message",
                        role: "assistant",
                        content: partsToSend.map((msg) => {
                            switch (msg.type) {
                                case "text":
                                case "output_text":
                                    return {
                                        type: "output_text",
                                        text: (msg as TextContent).text
                                    } as ResponseOutputText

                                default:
                                    throw new Error(
                                        `Unsupported assistant content type: ${msg.type}`
                                    );
                            }
                        })

                    } as ResponseInputItem;
                }

                case "tool_call":
                    return {
                        type: "function_call",
                        call_id: m.tool_call_id,
                        name: m.name,
                        arguments: JSON.stringify(m.arguments)
                    } as ResponseFunctionToolCall

                case "tool_call_output":
                    return {
                        type: "function_call_output",
                        call_id: m.tool_call_id,
                        output: typeof m.output === "string" ? m.output : JSON.stringify(m.output)

                    } as ResponseInputItem



                case "system": {
                    // Instructions come from several places (stored system
                    // prompt, the skill index, recalled memories) and use
                    // "text" or "input_text"; anything that isn't text is
                    // skipped rather than failing the whole request.
                    const parts = typeof m.content === "string"
                        ? [{ type: "input_text", text: m.content } as ResponseInputText]
                        : (m.content as ContentPart[])
                            .filter((msg) => ["text", "input_text", "output_text"].includes(msg.type) && typeof (msg as TextContent).text === "string")
                            .map((msg) => ({ type: "input_text", text: (msg as TextContent).text }) as ResponseInputText);
                    return { type: "message", role: "system", content: parts };
                }

                default:
                    return {
                        type: "message",
                        role: "user",
                        content: [{ type: "input_text", text: "[unreadable message]" }]
                    };
            }
        });

    }

    chat(messages: LLMMessage[], tools?: Tool[]): Promise<LLMResponse> {
        throw new Error("Method not implemented.");
    }

    summarize(system: string, text: string, _ctx?: SummarizeContext, opts?: SummarizeOptions) {
        return this.summarizeText(system, text, opts);
    }

    // One-shot completion for the context engine's summaries: OPENAI_SUMMARY_MODEL
    // (a cheaper model is fine for this), else the provider's default model.
    private async summarizeText(system: string, text: string, opts: SummarizeOptions = {}): Promise<{ text: string; usage?: TokenCounts; model?: string }> {
        const response = await this.client.responses.create({
            model: opts.model || process.env.OPENAI_SUMMARY_MODEL?.trim() || this.config.model,
            input: [
                { type: "message", role: "system", content: [{ type: "input_text", text: system }] },
                { type: "message", role: "user", content: [{ type: "input_text", text }] },
            ] as ResponseInputItem[],
            // Room for reasoning models' thinking plus a ~700-word summary.
            max_output_tokens: opts.maxTokens ?? 6000,
        });
        return { text: response.output_text ?? "", usage: openaiUsage(response.usage), model: response.model };
    }

    async summarizeChat(message: ResponseInputItem[]): Promise<string> {
        return (await this.generateTitle(message)).title;
    }

    // Also returns the tokens it used, so chatStream can report them.
    private async generateTitle(message: ResponseInputItem[]): Promise<{ title: string; usage?: TokenCounts; model?: string }> {
        const promptMessage: ResponseInputItem = {
            type: "message",
            role: "system",
            content: [
                {
                    type: "input_text",
                    text: `
                            You are an expert conversation title generator.

                            Your task is to generate a short, meaningful, and descriptive title that summarizes the user's message or conversation.

                            Rules:
                            - Return only the title.
                            - Do not include quotes or explanations.
                            - Use 4 to 8 words whenever possible.
                            - Focus on the main topic or intent.
                            - Preserve important technical terms, product names, and acronyms.
                            - Make the title specific and searchable.
                            - Use Title Case.
                            - Maximum 60 characters.

                            Examples:
                            User: "Can you explain how rotary positional embeddings work?"
                            Title: Rotary Positional Embeddings Explained

                            User: "What GPU do I need to run DeepSeek V3?"
                            Title: DeepSeek V3 GPU Requirements

                            User: "How does attention use query key and value matrices?"
                            Title: Query Key Value Attention

                            User: "I want to build an LLM from scratch"
                            Title: Building an LLM From Scratch

                            Return only the generated title.
                                `.trim(),
                },
            ],
        };

        const inputMessages = [promptMessage, ...message]
        try {
            const response = await this.client.responses.create({
                model: this.config.model,
                input: inputMessages,
                temperature: 0.3,
                max_output_tokens: 20,
            });
            return { title: response.output_text?.trim() || "New Conversation", usage: openaiUsage(response.usage), model: response.model };

        } catch (error) {
            console.error("Failed to generate title:", error);
            return { title: "New Conversation" };
        }

    }
    async *chatStream(messages: LLMMessage[], userId: string, sessionId: string, apiKey: string, signal: AbortSignal, model?: string, run?: ChatRunOptions): AsyncGenerator<LLMMessage, void, unknown> {
        const activeModel = model ?? this.config.model;
        const toolset: ToolSource = runToolset(run?.tools ?? this.tools, run);
        await this.messageService.runTransaction(sessionId, messages);
        const userSessionMessages = await this.messageService.loadMessages(sessionId);
        // Title after the first exchange (or for a chat still untitled). Not by
        // counting the model input: agent chats also carry their system prompt
        // and tool calls, which used to skip the title.
        const wantsTitle = await needsTitle(this.messageService, sessionId, userId, userSessionMessages);
        let titleGenerated = false;
        // The context engine picks what part of the stored history is sent
        // (recent messages + a summary of older ones); everything stays stored.
        const context = await contextEngine().assemble(userSessionMessages, {
            sessionId, userId, skillScope: run?.skillScope, model: activeModel, summarize: (system, text) => this.summarizeText(system, text),
        });
        for (const u of context.usage) yield usageIncrement(u.usage, u.model, "compaction");
        // The chat shows "Earlier messages summarized".
        if (context.compacted) yield { type: "context_compacted", auto: true } as unknown as LLMMessage;
        const parseUserSessionMessages = this.fromInput(context.messages);
        let inputMessages = [...parseUserSessionMessages];
        if (run?.systemPrompt) {
            inputMessages = [
                { type: "message", role: "system", content: [{ type: "input_text", text: run.systemPrompt }] } as ResponseInputItem,
                ...inputMessages,
            ];
        }
        // Agents bring their own MCP servers (as function tools), so the
        // env-configured hosted ones are only used for plain chats.
        const mcpTools = (run?.tools ? [] : this.getMcpServerConfigs()).map((server) => ({
            type: "mcp",
            server_label: server.label,
            server_url: server.url,
            require_approval: server.requireApproval ?? "never",
            ...(server.allowedTools ? { allowed_tools: server.allowedTools } : {}),
        }));
        const functionTools = toolset.getAll().map((def) => ({
            type: "function",
            name: def.name,
            description: def.description,
            parameters: def.parameters,
        }));
        const spreadsheetFileIds = Array.from(new Set(
            userSessionMessages.flatMap((m) => {
                if (m.role !== "user" || !Array.isArray(m.content)) return [];
                return (m.content as any[])
                    .filter((part) => part?.type === "input_file" && typeof part.openaiFileId === "string")
                    .map((part) => part.openaiFileId as string);
            })
        ));
        let forceFreshContainer = false;
        const buildCodeInterpreterTools = () => {
            if (!(run?.codeInterpreter ?? this.enableCodeInterpreter)) return [];
            const reusable = !forceFreshContainer ? this.findReusableContainer(userSessionMessages) : null;
            const canReuse = !!reusable && reusable.ageMs < this.CONTAINER_REUSE_WINDOW_MS;
            return [{
                type: "code_interpreter",
                container: canReuse
                    ? reusable!.containerId
                    : {
                        type: "auto",
                        ...(this.codeInterpreterMemory ? { memory_limit: this.codeInterpreterMemory } : {}),
                        ...(spreadsheetFileIds.length ? { file_ids: spreadsheetFileIds } : {}),
                    },
            }];
        };

        const collectedSources = new Set<string>();
        const collectedCodeFiles: Array<{ file_id: string; container_id: string; filename?: string; url?: string }> = [];
        const collectedCodeFileKeys = new Set<string>();

        // Text streamed for the current output item — saved if the user presses Stop.
        let pendingText = "";

        // Ends runaway tool use with one final, tool-less answer.
        const guard = new ToolLoopGuard(run?.limits);
        let wrapUpSent = false;

        let continueLoop = true;
        // This turn's tool loop must stay inside the model's context (loop_context.ts).
        const loopLimit = loopBudget(activeModel, configuredHistoryTokens());
        let overflowRetried = false;
        while (continueLoop) {
            if (signal.aborted) break;
            if (guard.shouldWrapUp) {
                if (wrapUpSent) {
                    yield { content: "", isDone: true, sources: collectedSources.size ? Array.from(collectedSources) : undefined };
                    break;
                }
                wrapUpSent = true;
                inputMessages = [...inputMessages, { type: "message", role: "system", content: [{ type: "input_text", text: guard.wrapUpInstruction() }] } as ResponseInputItem];
            }
            const functionCallTools = new Map<string, any>();
            const mcpCallTools = new Map<string, any>();
            const codeInterpreterCalls = new Map<string, { id: string; container_id?: string; code: string; status: string }>();
            let calledAnyToolThisTurn = false;
            // Function calls of this response, run together once it completes.
            const queuedCalls: { name: string; tool_call_id: string; arguments: string }[] = [];
            // OpenAI's own web search (research questions in Auto mode).
            const wireTools = [...functionTools, ...mcpTools, ...buildCodeInterpreterTools(), ...(run?.webSearch ? [{ type: "web_search" }] : [])];
            const overhead = estimateRequestTokens({ tools: wireTools });
            pruneToolResults(inputMessages, responsesResultSlots, { limit: loopLimit, overhead });
            // For an estimate if this request is billed but doesn't report usage (Stop, broken stream).
            const requestForEstimate = { input: inputMessages, tools: wireTools };
            let roundOutputChars = 0;
            let roundBilled = false;
            try {
                const res = await fetch(this.baseUrl, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${apiKey}`,
                    },
                    body: JSON.stringify({
                        model: activeModel,
                        input: inputMessages,
                        max_output_tokens: this.config.maxTokens,
                        temperature: this.config.temperature,
                        tools: wireTools.length ? wireTools : undefined,
                        ...(wrapUpSent && wireTools.length ? { tool_choice: "none" } : {}),
                        stream: true,
                    }),
                    signal,
                });

                if (!res.ok) {
                    let errBody: any = null;
                    try { errBody = await res.json(); } catch { }
                    const message = errBody?.error?.message ?? `HTTP ${res.status}`;
                    console.error(`[OpenAIProvider] OpenAI responses API returned ${res.status}:`, JSON.stringify(errBody ?? message));
                    const reusedContainerLooksExpired =
                        !forceFreshContainer &&
                        (res.status === 400 || res.status === 404) &&
                        /container/i.test(message);
                    if (reusedContainerLooksExpired) {
                        console.warn(`[OpenAIProvider] reused code-interpreter container was rejected ("${message}") — retrying once with a fresh container.`);
                        forceFreshContainer = true;
                        continue;
                    }
                    // Prompt too long: shorten this turn's tool results harder and try once more.
                    if (res.status === 400 && isContextOverflow(errBody ?? message)) {
                        if (!overflowRetried && pruneToolResults(inputMessages, responsesResultSlots, { limit: loopLimit * 0.6, overhead, force: true }) > 0) {
                            overflowRetried = true;
                            continue;
                        }
                        yield { type: "error", code: "context_overflow", message: OVERFLOW_MESSAGE, content: [{ type: "error", text: OVERFLOW_MESSAGE }] };
                        break;
                    }

                    if (res.status === 401) {
                        yield { type: "error", code: "auth", message: "Invalid API key.", content: [{ type: "auth", text: "Invalid API key." }] };
                    } else if (res.status === 429) {
                        yield { type: "error", code: "rate_limit", message: "Rate limit hit. Please wait and retry.", content: [{ type: "rate_limit", text: "Rate limit hit. Please wait and retry." }] };
                    } else if (res.status === 403) {
                        yield { type: "error", code: "permission", message: "Access denied.", content: [{ type: "permission", text: "Access denied." }] };
                    } else if (res.status >= 500) {
                        yield { type: "error", code: "server", message: "OpenAI server error. Try again shortly.", content: [{ type: "server", text: "OpenAI server error. Try again shortly." }] };
                    } else {
                        yield { type: "error", code: "error", message, content: [{ type: "error", text: message }] };
                    }
                    continueLoop = false;
                    break;
                }

                if (!res.body) {
                    yield { type: "error", code: "error", message: "No response body received.", content: [{ type: "error", text: "No response body received." }] };
                    continueLoop = false;
                    break;
                }

                const reader = res.body.getReader();
                const decoder = new TextDecoder("utf-8");
                let buffer = "";
                let sawResponseCompleted = false;

                readLoop:
                while (true) {
                    if (signal.aborted) {
                        await reader.cancel();
                        if (!roundBilled) { roundBilled = true; yield estimatedUsage(requestForEstimate, roundOutputChars, activeModel); }
                        await this.savePartialReply(sessionId, pendingText, activeModel);
                        pendingText = "";
                        continueLoop = false;
                        break;
                    }

                    const { done, value } = await reader.read();
                    if (done) break;

                    buffer += decoder.decode(value, { stream: true });

                    let frameEnd: number;
                    while ((frameEnd = buffer.indexOf("\n\n")) !== -1) {
                        const rawFrame = buffer.slice(0, frameEnd);
                        buffer = buffer.slice(frameEnd + 2);

                        const dataLine = rawFrame.split("\n").find((line) => line.startsWith("data:"));
                        if (!dataLine) continue;

                        const jsonStr = dataLine.slice("data:".length).trim();
                        if (jsonStr === "[DONE]") continue;

                        let event: any;
                        try {
                            event = JSON.parse(jsonStr);
                        } catch {
                            continue;
                        }

                        // Everything else the model writes is billed output too: tool arguments, reasoning summaries, code.
                        if (event.type !== "response.output_text.delta" && typeof event.type === "string" && event.type.endsWith(".delta") && typeof event.delta === "string") {
                            roundOutputChars += event.delta.length;
                        }

                        if (event.type === "response.output_text.delta") {
                            pendingText += event.delta ?? "";
                            roundOutputChars += (event.delta ?? "").length;
                            yield {
                                type: "message",
                                role: "assistant",
                                content: [{ type: "text", text: event.delta }] as ContentPart[]
                            };
                        }

                        if (event.type === "response.output_text.done") {
                            pendingText = "";
                            try {
                                const codeInterpreterParts: ContentPart[] = [...codeInterpreterCalls.values()].map((call) => ({
                                    type: "code_interpreter",
                                    code: call.code,
                                    status: call.status,
                                    container_id: call.container_id,
                                    files: collectedCodeFiles.filter((f) => !call.container_id || f.container_id === call.container_id),
                                } as unknown as ContentPart));

                                const assistantMessage: LLMMessage = {
                                    type: "message",
                                    role: "assistant",
                                    content: [{ type: "output_text", text: event.text }, ...codeInterpreterParts],
                                    sources: collectedSources.size ? Array.from(collectedSources) : undefined,
                                    metadata: { provider: "openai", model: activeModel },
                                };
                                await this.messageService.createLLMMessage(sessionId, assistantMessage);
                                inputMessages = [...inputMessages, ...this.fromInput([assistantMessage])];
                                if (wantsTitle && !titleGenerated) {
                                    titleGenerated = true;
                                    const generated = await this.generateTitle(inputMessages);
                                    if (generated.usage) yield usageIncrement(generated.usage, generated.model, "title");
                                    const titleToUpdate = generated.title;
                                    await this.messageService.updateTitle(sessionId, userId, titleToUpdate);
                                    yield { type: "session_title", content: titleToUpdate };
                                }
                            } catch (err) {
                                const errMsg = err instanceof Error ? err.message : String(err);
                                yield { type: "error", code: "error", message: `Error in generating response: ${errMsg}`, error: "Error in generating response", isDone: true };
                            }
                        }

                        if (event.type === "response.output_item.added" && event.item?.type === "function_call") {
                            functionCallTools.set(event.item.id ?? "", {
                                id: event.item.id,
                                name: event.item.name,
                                type: event.item.type,
                                tool_call_id: event.item.call_id,
                                arguments: "",
                            });
                            yield {
                                id: event.item.id,
                                name: event.item.name,
                                type: event.item.type,
                                tool_call_id: event.item.call_id,
                            } as LLMMessage;
                        }


                        if (event.type === "response.output_item.added" && event.item?.type === "mcp_call") {
                            mcpCallTools.set(event.item.id ?? "", {
                                id: event.item.id,
                                name: event.item.name,
                                serverLabel: event.item.server_label,
                            });
                            yield {
                                type: "mcp_call",
                                tool_call_id: event.item.id,
                                name: event.item.name,
                                server_label: event.item.server_label,
                            } as unknown as LLMMessage;
                        }


                        if (event.type === "response.output_item.added" && event.item?.type === "mcp_list_tools") {
                            yield {
                                type: "mcp_list_tools",
                                server_label: event.item.server_label,
                                tools: event.item.tools,
                            } as unknown as LLMMessage;
                        }

                        if (event.type === "response.output_item.added" && event.item?.type === "mcp_approval_request") {
                            yield {
                                type: "mcp_approval_request",
                                id: event.item.id,
                                name: event.item.name,
                                server_label: event.item.server_label,
                                arguments: event.item.arguments,
                            } as LLMMessage;

                        }

                        if (event.type === "response.output_item.added" && event.item?.type === "code_interpreter_call") {
                            codeInterpreterCalls.set(event.item.id ?? "", {
                                id: event.item.id,
                                container_id: event.item.container_id,
                                code: "",
                                status: "in_progress",
                            });
                            yield {
                                type: "code_interpreter_call",
                                tool_call_id: event.item.id,
                            } as unknown as LLMMessage;
                        }

                        if (event.type === "response.code_interpreter_call_code.delta") {
                            const call = codeInterpreterCalls.get(event.item_id);
                            if (call) {
                                call.code += event.delta ?? "";
                                yield {
                                    type: "code_interpreter_call_code_delta",
                                    tool_call_id: event.item_id,
                                    delta: event.delta,
                                } as unknown as LLMMessage;
                            }
                        }

                        if (event.type === "response.code_interpreter_call_code.done") {
                            const call = codeInterpreterCalls.get(event.item_id);
                            if (call) {
                                call.code = event.code ?? call.code;
                                yield {
                                    type: "code_interpreter_call_code_done",
                                    tool_call_id: event.item_id,
                                    code: call.code,
                                } as unknown as LLMMessage;
                            }
                        }

                        if (event.type === "response.code_interpreter_call.interpreting") {
                            const call = codeInterpreterCalls.get(event.item_id);
                            if (call) call.status = "interpreting";
                            yield {
                                type: "code_interpreter_call_status",
                                tool_call_id: event.item_id,
                                status: "interpreting",
                            } as unknown as LLMMessage;
                        }

                        if (event.type === "response.code_interpreter_call.completed") {
                            const call = codeInterpreterCalls.get(event.item_id);
                            if (call) call.status = "completed";
                            yield {
                                type: "code_interpreter_call_status",
                                tool_call_id: event.item_id,
                                status: "completed",
                            } as unknown as LLMMessage;
                        }

                        if (event.type === "response.output_item.done" && event.item?.type === "code_interpreter_call") {
                            const call = codeInterpreterCalls.get(event.item.id);
                            if (call && !call.container_id && event.item.container_id) {
                                call.container_id = event.item.container_id;
                            }
                        }

                        if (event.type === "response.code_interpreter_call.failed") {
                            const call = codeInterpreterCalls.get(event.item_id);
                            if (call) call.status = "failed";
                            const ciErrMsg = `Code interpreter call failed: ${event.error?.message ?? event.response?.error?.message ?? "unknown"}`;
                            yield {
                                type: "code_interpreter_call_status",
                                tool_call_id: event.item_id,
                                status: "failed",
                                message: ciErrMsg,
                            } as unknown as LLMMessage;
                        }

                        if (event.type === "response.output_text.annotation.added" && event.annotation?.type === "container_file_citation") {
                            const fileKey = `${event.annotation.container_id}:${event.annotation.file_id}`;
                            if (!collectedCodeFileKeys.has(fileKey)) {
                                collectedCodeFileKeys.add(fileKey);
                                const fileRef: { file_id: string; container_id: string; filename?: string; url?: string } = {
                                    file_id: event.annotation.file_id as string,
                                    container_id: event.annotation.container_id as string,
                                    filename: event.annotation.filename as string | undefined,
                                };
                                collectedCodeFiles.push(fileRef);
                                const persisted = await this.persistCodeInterpreterFile(
                                    fileRef.container_id,
                                    fileRef.file_id,
                                    fileRef.filename,
                                    userId,
                                    apiKey
                                );
                                if (persisted) fileRef.url = persisted.url;

                                yield {
                                    type: "code_interpreter_file",
                                    file_id: fileRef.file_id,
                                    container_id: fileRef.container_id,
                                    filename: fileRef.filename,
                                    url: fileRef.url,
                                } as unknown as LLMMessage;
                            }
                        }

                        if (event.type === "response.function_call_arguments.done") {
                            const item = functionCallTools.get(event.item_id);
                            if (item) {
                                item.arguments = event.arguments;
                                yield {
                                    type: "function_call_arguments",
                                    tool_call_id: item.tool_call_id,
                                    arguments: item.arguments,
                                } as LLMMessage;
                                // Runs when the response completes, so calls the model made
                                // together (e.g. several helper agents) can run in parallel.
                                queuedCalls.push(item);
                                functionCallTools.delete(event.item_id);
                            }
                        }


                        if (event.type === "response.mcp_call_arguments.done") {
                            const item = mcpCallTools.get(event.item_id);
                            if (item) {
                                yield {
                                    type: "mcp_call_arguments",
                                    tool_call_id: item.id,
                                    name: item.name,
                                    args: event.arguments,
                                } as unknown as LLMMessage;
                            }
                        }

                        if (event.type === "response.mcp_call.completed") {
                            const item = mcpCallTools.get(event.item_id);
                            yield {
                                type: "mcp_call_output",
                                tool_call_id: item?.id,
                                output: event.output,
                            } as unknown as LLMMessage;
                            if (item) mcpCallTools.delete(event.item_id);
                        }

                        if (event.type === "response.mcp_call.failed") {
                            const mcpErrMsg = `MCP call failed: ${event.error?.message ?? "unknown"}`;
                            yield {
                                type: "error",
                                code: "error",
                                message: mcpErrMsg,
                                error: mcpErrMsg,
                            } as unknown as LLMMessage;
                            mcpCallTools.delete(event.item_id);
                        }

                        if (event.type === "response.completed") {
                            sawResponseCompleted = true;
                            if (event.response?.usage) { roundBilled = true; const u = openaiUsage(event.response.usage); guard.addTokens(u.input_tokens + u.output_tokens); yield usageIncrement(u, event.response.model ?? activeModel); }
                            const searches = (event.response?.output ?? []).filter((o: any) => o?.type === "web_search_call").length;
                            if (searches > 0) yield feeIncrement("web_search", searches * WEB_SEARCH_USD, event.response?.model ?? activeModel);
                            for (const o of event.response?.output ?? [] as any[]) {
                                for (const part of (o as any)?.type === "message" ? (o as any).content ?? [] : []) {
                                    for (const a of part?.annotations ?? []) if (a?.type === "url_citation" && typeof a.url === "string") collectedSources.add(a.url);
                                }
                            }
                            if (queuedCalls.length) {
                                const items = queuedCalls.splice(0);
                                const requests: ToolCallRequest[] = items.map((item) => {
                                    try {
                                        return { name: item.name, args: item.arguments ? JSON.parse(item.arguments) : {} };
                                    } catch {
                                        return { name: item.name, args: {}, invalid: `Model produced invalid JSON arguments for "${item.name}": ${item.arguments}` };
                                    }
                                });
                                const db = await this.messageService.rawDb() as unknown as IDatabaseAdapter;
                                const outcomes = yield* runToolCalls(toolset, requests, { db, userId, sessionId, kbScope: run?.kbScope }, signal);
                                for (const [k, item] of items.entries()) {
                                    const parsedArgs = requests[k].args;
                                    const outcome = outcomes[k];
                                    let result: string;
                                    try {
                                        if (!outcome.ok) throw outcome.error;
                                        const toolOutput = outcome.value;
                                        result = typeof toolOutput === "string" ? toolOutput : JSON.stringify(toolOutput);
                                        yield { type: "function_call_output", tool_call_id: item.tool_call_id, output: result } as LLMMessage;
                                        guard.record(item.name, result);
                                        if (item.name === this.RAG_TOOL_NAME) {
                                            const filenames = ragSourceFiles(toolOutput);
                                            if (filenames.length) {
                                                filenames.forEach((f) => collectedSources.add(f));
                                                yield { type: "sources", tool_call_id: item.tool_call_id, sources: Array.from(collectedSources) } as unknown as LLMMessage;
                                            }
                                        }
                                    } catch (toolErr) {
                                        const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
                                        result = JSON.stringify({ error: true, message: errMsg, hint: "Tool execution failed. Do not retry with the same arguments." });
                                        guard.record(item.name, result, true);
                                        yield { type: "function_call_output", tool_call_id: item.tool_call_id, error: result } as LLMMessage;
                                    }

                                    const toolCall: LLMMessage = { role: "tool_call", type: "tool_call", tool_call_id: item.tool_call_id, name: item.name, arguments: parsedArgs };
                                    const toolResult: LLMMessage = { role: "tool_call_output", type: "tool_call_output", tool_call_id: item.tool_call_id, output: result };
                                    try {
                                        await this.messageService.runTransaction(sessionId, [toolCall, toolResult]);
                                    } catch (dbErr) {
                                        const dbErrMsg = dbErr instanceof Error ? dbErr.message : String(dbErr);
                                        yield { type: "error", code: "error", message: `Something went wrong while saving the tool result: ${dbErrMsg}`, error: "Something went wrong while saving the tool result. Please try again." } as LLMMessage;
                                        continueLoop = false;
                                    }
                                    inputMessages = [...inputMessages, ...this.fromInput([toolCall, toolResult])];
                                }
                                calledAnyToolThisTurn = true; // a real tool ran; the model still needs a follow-up request to see its output
                            }
                            if (!functionCallTools.size && !mcpCallTools.size) {
                                if (calledAnyToolThisTurn) {
                                    guard.endRound();
                                    break readLoop;
                                }
                                yield {
                                    content: "",
                                    isDone: true,
                                    sources: collectedSources.size ? Array.from(collectedSources) : undefined,
                                };
                                continueLoop = false;
                                break readLoop;
                            }
                        }

                        // Cut off (output limit, content filter) or failed: what it used is still billed.
                        if ((event.type === "response.incomplete" || event.type === "response.failed") && event.response?.usage && !roundBilled) {
                            roundBilled = true;
                            yield usageIncrement(openaiUsage(event.response.usage), event.response.model ?? activeModel);
                        }
                        if (event.type === "response.incomplete") {
                            const why = event.response?.incomplete_details?.reason;
                            const msg = why === "max_output_tokens" ? "Response was cut off (max_tokens reached)." : `The response stopped early${why ? ` (${why})` : ""}.`;
                            if (pendingText) await this.savePartialReply(sessionId, pendingText, activeModel);
                            pendingText = "";
                            yield { type: "error", code: why === "max_output_tokens" ? "max_tokens" : "error", message: msg, content: [{ type: "error", text: msg }] };
                            continueLoop = false;
                            sawResponseCompleted = true;
                            break readLoop;
                        }
                        if (event.type === "response.failed") {
                            throw new Error(`OpenAI response failed: ${event.response?.error?.message ?? "unknown"}`);
                        }
                    }
                }

                if (continueLoop && !sawResponseCompleted) {
                    if (!roundBilled && roundOutputChars > 0) { roundBilled = true; yield estimatedUsage(requestForEstimate, roundOutputChars, activeModel); }
                    yield { type: "error", code: "error", message: "Stream ended unexpectedly.", content: [{ type: "error", text: "Stream ended unexpectedly." }] };
                    continueLoop = false;
                }

            } catch (err: any) {
                if (err?.name === "AbortError") {
                    if (!roundBilled) { roundBilled = true; yield estimatedUsage(requestForEstimate, roundOutputChars, activeModel); }
                    await this.savePartialReply(sessionId, pendingText, activeModel);
                    pendingText = "";
                    yield { type: "cancelled", content: [{ type: "aborted", text: "Request cancelled." }] };
                } else {
                    console.error("[OpenAIProvider] chatStream request threw:", err);
                    // Broke while the model was writing: that output was billed.
                    if (!roundBilled && roundOutputChars > 0) { roundBilled = true; yield estimatedUsage(requestForEstimate, roundOutputChars, activeModel); }
                    const errMsg = err?.message ?? "unexpected";
                    yield { type: "error", code: "error", message: errMsg, content: [{ type: "error", text: errMsg }] };
                    continueLoop = false;
                }
                continueLoop = false;
            }
        }
    }
    // Keeps what the user already saw on screen when they pressed Stop, so a
    // reload shows the same partial answer instead of nothing.
    private async savePartialReply(sessionId: string, text: string, model: string): Promise<void> {
        if (!text) return;
        try {
            await this.messageService.createLLMMessage(sessionId, {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text }],
                metadata: { provider: "openai", model, cancelled: true },
            });
        } catch (err) {
            console.error("[OpenAIProvider] failed to save partial reply:", err);
        }
    }

    private findReusableContainer(messages: LLMMessage[]): { containerId: string; ageMs: number } | null {
        for (let i = messages.length - 1; i >= 0; i--) {
            const m = messages[i];
            if (m.role !== "assistant" || !Array.isArray(m.content)) continue;

            const ciPart = (m.content as any[])
                .slice()
                .reverse()
                .find((p) => p?.type === "code_interpreter" && typeof p.container_id === "string");
            if (!ciPart) continue;

            const createdAtMs = m.createdAt ? new Date(m.createdAt).getTime() : NaN;
            if (Number.isNaN(createdAtMs)) return null;

            return { containerId: ciPart.container_id, ageMs: Date.now() - createdAtMs };
        }
        return null;
    }
    private async persistCodeInterpreterFile(
        containerId: string,
        fileId: string,
        filename: string | undefined,
        userId: string,
        apiKey: string
    ): Promise<{ url: string; key: string } | undefined> {
        if (!this.fileStore) return undefined;
        try {
            // Ids come from the model's stream: check them like any other input.
            if (!isContainerId(containerId) || !isContainerFileId(fileId)) return undefined;
            const contentRes = await fetch(
                containerFileUrl(containerId, fileId, true),
                { headers: { Authorization: `Bearer ${apiKey}` } }
            );
            if (!contentRes.ok) {
                console.warn(`[OpenAIProvider] could not fetch code interpreter file ${fileId} to persist (status ${contentRes.status})`);
                return undefined;
            }

            const buffer = Buffer.from(await contentRes.arrayBuffer());
            const mimetype = contentRes.headers.get("content-type") ?? "application/octet-stream";
            const safeName = (filename ?? fileId).split("/").pop() || fileId;

            const [uploaded] = await this.fileStore.uploadAndGetUrls(
                [{ buffer, originalname: `${fileId}_${safeName}`, mimetype }],
                `${userId}/code-interpreter-files/`,
                { expiresInSeconds: this.CODE_INTERPRETER_FILE_URL_TTL_SECONDS }
            );
            return uploaded ? { url: uploaded.url, key: uploaded.key } : undefined;
        } catch (error) {
            console.error(`[OpenAIProvider] failed to persist code interpreter file ${fileId}:`, error);
            return undefined;
        }
    }

    private getMcpServerConfigs(): Array<{ label: string; url: string; requireApproval?: string; allowedTools?: string[] }> {
        if (!this.enableDeepwikiMcp) return [];
        return [
            {
                label: "deepwiki",
                url: "https://mcp.deepwiki.com/mcp",
                requireApproval: "never",
            },
        ];
    }

    getProvider(): string {
        return "openai";
    }

    getModel(): string {
        return this.config.model;
    }

    getModels(): string[] {
        return this.config.models ?? [this.config.model];
    }
}

// OpenAI counts cached input inside input_tokens; split it out so usage is
// comparable with Claude's.
function openaiUsage(u: any): TokenCounts {
    const cached = u?.input_tokens_details?.cached_tokens ?? 0;
    return {
        input_tokens: Math.max(0, (u?.input_tokens ?? 0) - cached),
        output_tokens: u?.output_tokens ?? 0,
        cache_read_tokens: cached,
        cache_write_tokens: 0,
    };
}

// The file names a knowledge-base search returned (its sources).
function ragSourceFiles(toolOutput: unknown): string[] {
    try {
        const parsed = typeof toolOutput === "string" ? JSON.parse(toolOutput) : toolOutput;
        const results: any[] = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
        return results.map((r) => r?.source_file).filter((f: unknown): f is string => typeof f === "string" && f.length > 0);
    } catch {
        return [];
    }
}

// function_call_output items in a Responses input list, oldest first (for loop_context.ts).
function responsesResultSlots(items: any[]): ResultSlot[] {
    const slots: ResultSlot[] = [];
    items.forEach((item, i) => {
        if (item?.type !== "function_call_output") return;
        const text = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
        slots.push({ text, replace: (t) => { items[i] = { ...item, output: t }; } });
    });
    return slots;
}
