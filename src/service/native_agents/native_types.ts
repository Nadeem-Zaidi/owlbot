import { NativeAgentInput, NativeProvider } from "../../repository/native_agent_repository";
import { TokenCounts } from "../../repository/usage_repository";
import type { LLMKeyRow } from "../../repository/llm_key_repository";
import type { ModelPreference } from "../../repository/model_preference_repository";

// What the provider needs to build its agent object.
export type NativeAgentSpec = Omit<NativeAgentInput, "provider" | "icon">;

// A tool our server runs on the agent's behalf (the provider calls it, we
// answer). Used for the knowledge base, which lives in our database.
export type NativeTool = {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    run: (args: Record<string, unknown>) => Promise<string>;
};

// The hosted browser asking before it continues (OpenAI computer use).
export type ApprovalField = { id: string; label: string; required: boolean; type: string };
export type ApprovalRequest =
    | { kind: "origin"; requestId: string; origin: string; reason: string | null }
    | { kind: "signin"; requestId: string; origin: string | null; reason: string | null; fields: ApprovalField[]; options: { id: string; label: string; field_ids: string[] }[] };
export type ApprovalAnswer =
    | { kind: "origin"; decision: "approve" | "deny" | "cancel" }
    | { kind: "signin"; action: "submit"; fields: { field_id: string; value: string }[]; selected_option?: string | null }
    | { kind: "signin"; action: "cancel" };

export const cancelAnswer = (req: ApprovalRequest): ApprovalAnswer =>
    req.kind === "origin" ? { kind: "origin", decision: "cancel" } : { kind: "signin", action: "cancel" };

// One turn, as a provider-neutral stream.
export type NativeTurnEvent =
    | { type: "text"; text: string }
    | { type: "approval_request"; request: ApprovalRequest }
    | { type: "approval_resolved"; requestId: string; outcome: string }
    | { type: "screenshot"; id: string; image: string }
    | { type: "tool_start"; id: string; name: string; input?: unknown }
    | { type: "tool_end"; id: string; name: string; output?: string; isError?: boolean }
    | { type: "usage"; usage: Partial<TokenCounts>; model?: string }
    // A file the agent made in its sandbox, downloaded for the user.
    | { type: "file"; filename: string; mime: string; data: Buffer }
    | { type: "error"; message: string };

// A file or image the user attached to their message.
export type NativeAttachment = { kind: "image" | "file"; filename: string; mime: string; data: Buffer };

// Limits on what goes into and comes out of a provider's sandbox per turn.
export const ATTACHMENT_LIMITS = { maxFiles: 10, maxBytes: 20 * 1024 * 1024 };
export const OUTPUT_LIMITS = { maxFiles: 10, maxBytes: 25 * 1024 * 1024 };

// Said once per session so files the agent makes end up where we collect them.
export const outputsHint = (dir: string) =>
    `(Note from the app: when you create a file for the user — a spreadsheet, document, chart, CSV, image… — save it in ${dir}. ` +
    "Files saved there are given to the user to download.)";

export type NativeTurnOptions = {
    // Our chat's id (DeepSeek's file workspace belongs to it).
    chatSessionId: string;
    // Earlier turns of this chat, oldest first. Only given to backends that
    // run here (hostsSessions: false); hosted ones keep their own session.
    history?: { role: "user" | "assistant"; text: string }[];
    remoteAgentId: string;
    remoteSessionId: string | null;
    spec: NativeAgentSpec;
    title: string;
    text: string;
    // Images and files sent with this message.
    attachments?: NativeAttachment[];
    tools: NativeTool[];
    signal: AbortSignal;
    // Called once a new remote session exists, so it can be reused next turn.
    onSession: (remoteSessionId: string) => Promise<void>;
    // Asks the user to answer a browser approval; omitted → requests are cancelled.
    approve?: (req: ApprovalRequest) => Promise<ApprovalAnswer>;
};

// What a provider's agents can do, so the agent form shows only what works.
export type NativeFeatures = {
    // "search": web search and page fetch; "fetch": reading pages by URL only.
    web: "search" | "fetch";
    // "container": files plus shell/code in a hosted container; "files": a
    // file workspace per chat, no code execution.
    sandbox: "container" | "files";
    browser: boolean;
    // Agents made in the provider's console can be linked by id.
    import: boolean;
    // Takes images/files with a message, and hands back files it makes.
    attachments: boolean;
    outputFiles: boolean;
};

// An agent read from the provider's console, for linking.
export type ImportedAgent = {
    remoteId: string;
    version: number | null;
    name: string;
    description: string;
    instructions: string;
    model: string;
    web_search: boolean;
    code_sandbox: boolean;
    browser: boolean;
    mcp_servers: { name: string; url: string }[];
    metadata: Record<string, string>;
    archived: boolean;
};

export interface NativeBackend {
    readonly provider: NativeProvider;
    readonly label: string;
    readonly features: NativeFeatures;
    // False when the agent loop runs on this server: the service then passes
    // the chat's history with each turn.
    readonly hostsSessions: boolean;
    models(): string[];
    createAgent(spec: NativeAgentSpec, tools: NativeTool[]): Promise<{ remoteId: string; version: number | null }>;
    updateAgent(remoteId: string, spec: NativeAgentSpec, tools: NativeTool[]): Promise<{ version: number | null }>;
    // Claude has no delete (archive is permanent and blocks new sessions); OpenAI deletes.
    removeAgent(remoteId: string): Promise<void>;
    removeSession(remoteSessionId: string): Promise<void>;
    runTurn(opts: NativeTurnOptions): AsyncGenerator<NativeTurnEvent>;
    // Reads an agent made in the provider's console (features.import).
    importAgent?(remoteId: string): Promise<ImportedAgent>;
}

// A user's own API key, decrypted, for building a backend on it.
export type OwnKeyRef = { id: string; apiKey: string; baseUrl: string | null; models: string[]; stamp: number };

// The user's own keys and model-source preference (the ModelRegistry).
export interface NativeKeySource {
    listOwnKeys(userId: string): Promise<LLMKeyRow[]>;
    ownKey(userId: string, keyId: string): Promise<{ row: LLMKeyRow; apiKey: string } | null>;
    preference(userId: string): Promise<ModelPreference>;
}

// Which provider's agents a saved key can run: OpenAI and Anthropic keys,
// and an OpenAI-compatible key pointing at DeepSeek's API.
export function keyProvider(k: Pick<LLMKeyRow, "kind" | "base_url">): NativeProvider | null {
    if (k.kind === "anthropic") return "anthropic";
    if (k.kind === "openai") return "openai";
    if (k.kind === "openai_compatible" && k.base_url) {
        try {
            if (new URL(k.base_url).hostname.toLowerCase() === "api.deepseek.com") return "deepseek";
        } catch { /* not a URL */ }
    }
    return null;
}

export function envList(name: string, fallback: string[]): string[] {
    const raw = process.env[name];
    const list = raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
    return list.length ? list : fallback;
}

export const short = (v: unknown, max = 4000): string => {
    const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
    return s.length > max ? `${s.slice(0, max)}…` : s;
};

// A file name safe to use as a path in the sandbox.
export function safeName(raw: string): string {
    const base = String(raw ?? "").split(/[\\/]/).pop() ?? "";
    const clean = base.replace(/[^\w.\- ()]+/g, "_").replace(/^\.+/, "").slice(0, 120).trim();
    return clean || "file";
}
