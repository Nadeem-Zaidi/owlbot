import { ChatRunOptions, ILLM } from "../../interfaces/illm";
import { LLMMessage } from "../../types/llm_message";
import type { ToolDefinition } from "../../types/type";
import type { RunLimits } from "../../llms/tool_loop_guard";

// Where a turn came from. Every surface (web app, WhatsApp, schedules, …)
// runs turns through the same AgentRuntime; the channel only changes small
// things such as whether a human is there to answer approval prompts.
export type RunChannel = "web" | "whatsapp" | "telegram" | "schedule" | "pipeline" | "api";

// One user turn to run in a session.
export type RunRequest = {
    channel: RunChannel;
    userId: string;
    sessionId: string;
    input: LLMMessage;
    // Model choice. `strictModel` (web) rejects an unknown provider/model with
    // a 400; otherwise (WhatsApp's saved choice) it falls back to the default.
    provider?: string | null;
    model?: string | null;
    strictModel?: boolean;
    // First message of a chat started from an agent's card: attach the chat
    // to that agent. Later turns use whatever the session is attached to.
    agentId?: string;
    nativeAgentId?: string;
    // Knowledge-base folder for plain chats (the active team workspace's).
    kbScope?: string;
    // Set when the chat runs in the Owl Bot desktop app with local commands
    // switched on (X-Owl-Desktop header). Only a hint: nothing runs without
    // the user's approval in the app. `email` is the signed-in user's.
    localCommands?: { email: string | null; platform: string };
    // Opt-in tool packs the user turned on in this chat ("documents").
    toolPacks?: string[];
    // Extra instructions for a plain chat turn (SDK callers); agents use their own.
    instructions?: string;
    // Tools that run on the SDK caller's machine (core/client_tools). Not for provider agents.
    extraTools?: ToolDefinition[];
    // The caller's budget for this answer (SDK), replacing the default / the agent's own.
    limits?: RunLimits;
};

// What a session's turn runs on, after resolving its agent and model.
export type RunTarget =
    | { kind: "chat"; llm: ILLM; model: string; run?: { kbScope?: string; toolPacks?: string[]; systemPrompt?: string } }
    | { kind: "agent"; llm: ILLM; model: string; run: ChatRunOptions; agentId: string }
    | { kind: "native"; llm: ILLM; model: string; run?: undefined; agentId: string };

// The reply of a non-interactive turn (WhatsApp, schedules), collected from
// the stream.
export type CollectedReply = {
    text: string;
    sources: string[];
    error: string | null;
    cancelled: boolean;
    // Word/Excel files the assistant created in this turn.
    files?: { id: string; filename: string; kind: string; size: number }[];
};
