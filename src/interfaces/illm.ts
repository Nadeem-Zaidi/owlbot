import { RunLimits } from "../llms/tool_loop_guard";
import { LLMMessage, Tool, ToolCall } from "../types/llm_message";
import { LLMResponse } from "../types/llm_response";
import { ToolContext, ToolDefinition } from "../types/type";

// Anything that can list tools and run them (the global LLMTool registry, or
// an agent's own tool set).
export interface ToolSource {
    getAll(): ToolDefinition[];
    executeTool(name: string, args: Record<string, any>, ctx: ToolContext): Promise<any>;
}

// Per-request overrides used when chatting with an agent.
export type ChatRunOptions = {
    systemPrompt?: string;     // prepended to the conversation's system instructions
    tools?: ToolSource;        // replaces the default tool registry
    codeInterpreter?: boolean; // OpenAI hosted code interpreter (default: env setting)
    skillScope?: { mode: "all" | "selected" | "none"; ids: string[] }; // which skills the agent may load
    // Knowledge-base folder the tools search: a workspace's shared one
    // ("ws_<id>") or, when unset, the chatting user's own.
    kbScope?: string;
    // The agent's own budget for one answer (rounds, minutes, tokens).
    limits?: RunLimits;
    // Opt-in tool packs turned on for this run ("documents" = Word & Excel).
    toolPacks?: string[];
    // Tools added on top of the run's tool set (the SDK caller's own; they win on a name clash).
    extraTools?: ToolDefinition[];
    // Privacy router: tools get real values, their results go back masked.
    privacy?: { reveal(args: Record<string, any>): Record<string, any>; conceal(output: unknown): unknown };
};


export type StreamChunk = {
    type:string;
    content: string;
    isToolCall: boolean;
    toolCalls?: Record<string, any>;
    isDone: boolean;
}


export interface ILLM{
    chat(messages:LLMMessage[],tools:Tool[]):Promise<LLMResponse>;
    // `model` overrides the provider's default for this request; it must be one of getModels().
    // `run` carries an agent's instructions and tools; omit it for a normal chat.
    chatStream(messages:LLMMessage[],userId:string,sessionId:string,apiKey:string,signal:AbortSignal,model?:string,run?:ChatRunOptions):AsyncGenerator<LLMMessage,unknown,void>
    summarizeChat(message:any,userId:string,sessionId:string):Promise<string>
    getProvider():string;
    getModel():string;
    // Models selectable for this provider; callers fall back to [getModel()] when absent.
    getModels?():string[];
    supportsTools(): boolean;
}