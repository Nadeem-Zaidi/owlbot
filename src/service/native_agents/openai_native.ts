// The Agents API needs openai v7; the rest of the app stays on v6 for now.
import OpenAI from "openai-agents-v7";
import { ApprovalAnswer, ApprovalRequest, ImportedAgent, NativeAgentSpec, NativeAttachment, NativeBackend, NativeFeatures, NativeTool, NativeTurnEvent, NativeTurnOptions, OUTPUT_LIMITS, cancelAnswer, envList, outputsHint, safeName, short } from "./native_types";

// OpenAI publishes files saved here as session artifacts when a turn ends.
const OUTPUTS_DIR = "/workspace/outputs/";
const INPUTS_DIR = "/workspace/inputs/";
// Inline environment files: 5 MiB each, 10 MiB per request (before base64).
const INLINE_MAX = 5 * 1024 * 1024;
const INLINE_TOTAL_MAX = 10 * 1024 * 1024;

// OpenAI Agents API (beta): OpenAI stores the agent, runs the harness, and
// (optionally) hosts a sandbox container per session.
export class OpenAINativeBackend implements NativeBackend {
    readonly provider = "openai" as const;
    readonly label = "ChatGPT";
    readonly features: NativeFeatures = { web: "search", sandbox: "container", browser: true, import: true, attachments: true, outputFiles: true };
    readonly hostsSessions = true;
    private client: OpenAI;

    constructor(apiKey: string) {
        this.client = new OpenAI({ apiKey });
    }

    models(): string[] {
        return envList("OPENAI_NATIVE_AGENT_MODELS", ["gpt-6-astra"]);
    }

    private agentBody(spec: NativeAgentSpec, tools: NativeTool[]) {
        const list: any[] = [];
        if (spec.web_search) list.push({ type: "web_search" });
        // A browser on OpenAI's side; screenshots come back so the chat can show them.
        if (spec.browser) list.push({ type: "computer_use", include_screenshots: true });
        for (const s of spec.mcp_servers) list.push({ type: "mcp", server_label: s.name, transport: { type: "http", server_url: s.url } });
        for (const t of tools) list.push({ type: "function", name: t.name, description: t.description, parameters: t.parameters });
        return {
            name: spec.name,
            model: spec.model,
            instructions: spec.instructions || null,
            metadata: { app: "owlbot", ...(spec.description ? { description: spec.description.slice(0, 500) } : {}) },
            tools: list,
        };
    }

    async createAgent(spec: NativeAgentSpec, tools: NativeTool[]) {
        const agent = await this.client.beta.agents.create(this.agentBody(spec, tools));
        return { remoteId: agent.id, version: null };
    }

    async updateAgent(remoteId: string, spec: NativeAgentSpec, tools: NativeTool[]) {
        await this.client.beta.agents.update(remoteId, this.agentBody(spec, tools));
        return { version: null };
    }

    async removeAgent(remoteId: string) {
        await this.client.beta.agents.delete(remoteId);
    }

    async removeSession(remoteSessionId: string) {
        await this.client.beta.agents.sessions.delete(remoteSessionId);
    }

    // An agent made on OpenAI's platform. Its tools stay as defined there;
    // the sandbox is chosen per session, so the importer decides it.
    async importAgent(remoteId: string): Promise<ImportedAgent> {
        const a = await this.client.beta.agents.retrieve(remoteId);
        const tools: any[] = a.tools ?? [];
        return {
            remoteId: a.id,
            version: null,
            name: a.name ?? "",
            description: a.metadata?.description ?? "",
            instructions: a.instructions ?? "",
            model: a.model,
            web_search: tools.some((t) => t.type === "web_search"),
            code_sandbox: false,
            browser: tools.some((t) => t.type === "computer_use"),
            mcp_servers: [],
            metadata: a.metadata ?? {},
            archived: false,
        };
    }

    // The user's message: text (plus notes about files) and images.
    private input(o: NativeTurnOptions, images: NativeAttachment[], notes: string[]) {
        const text = [o.text, ...notes].filter(Boolean).join("\n\n") || "(see the attached images)";
        return [{
            role: "user" as const,
            content: [
                ...images.map((i) => ({ type: "input_image" as const, image_url: `data:${i.mime === "image/jpg" ? "image/jpeg" : i.mime};base64,${i.data.toString("base64")}` })),
                { type: "input_text" as const, text },
            ],
        }];
    }

    // A running session's environment takes new files one at a time.
    private async addFiles(sid: string, files: NativeAttachment[], hosted: boolean): Promise<string[]> {
        if (!hosted) return files.map(noSandboxNote);
        let envId: string | null = null;
        try {
            const session: any = await this.client.beta.agents.sessions.retrieve(sid);
            envId = session?.environment?.type === "openai_hosted" ? session.environment.id : null;
        } catch (err: any) {
            console.warn("[openai-native] couldn't read the session's environment:", err?.message ?? err);
        }
        const notes: string[] = [];
        for (const f of files) {
            const path = `${INPUTS_DIR}${Date.now().toString(36)}-${safeName(f.filename)}`;
            if (!envId || f.data.length > INLINE_MAX) {
                notes.push(`[Attached file "${f.filename}" couldn't be added to the sandbox${f.data.length > INLINE_MAX ? " (over 5 MB)" : ""} — start a new chat to send it]`);
                continue;
            }
            try {
                await this.client.beta.agents.environments.files.create(envId, { type: "inline", path, data: f.data.toString("base64") });
                notes.push(`[Attached file "${f.filename}" is at ${path}]`);
            } catch (err: any) {
                console.warn(`[openai-native] couldn't add ${f.filename}:`, err?.message ?? err);
                notes.push(`[Attached file "${f.filename}" couldn't be added to the sandbox — start a new chat to send it]`);
            }
        }
        return notes;
    }

    // Artifacts this turn published (files under /workspace/outputs).
    private async *outputFiles(sid: string, turnId: string): AsyncGenerator<NativeTurnEvent> {
        const artifacts = this.client.beta.agents.sessions.artifacts;
        let found: any[] = [];
        for (let attempt = 0; attempt < 2 && !found.length; attempt++) {
            if (attempt) await new Promise((r) => setTimeout(r, 1500));
            try {
                found = [];
                for await (const a of artifacts.list(sid, { order: "desc" }) as AsyncIterable<any>) {
                    if (a.turn_id !== turnId) continue;
                    found.push(a);
                    if (found.length >= OUTPUT_LIMITS.maxFiles) break;
                }
            } catch (err: any) {
                console.warn("[openai-native] couldn't list session artifacts:", err?.message ?? err);
                return;
            }
        }
        for (const a of found) {
            const filename = String(a.path ?? "file").split("/").pop() || "file";
            if ((a.size_bytes ?? 0) > OUTPUT_LIMITS.maxBytes) {
                yield { type: "error", message: `"${filename}" is too large to download here (over ${OUTPUT_LIMITS.maxBytes / 1024 / 1024} MB).` };
                continue;
            }
            try {
                const res = await artifacts.content(a.id, { session_id: sid });
                const data = Buffer.from(await res.arrayBuffer());
                yield { type: "file", filename, mime: res.headers.get("content-type") || "application/octet-stream", data };
            } catch (err: any) {
                console.warn(`[openai-native] couldn't download artifact ${a.id}:`, err?.message ?? err);
            }
        }
    }

    async *runTurn(o: NativeTurnOptions): AsyncGenerator<NativeTurnEvent> {
        const sessions = this.client.beta.agents.sessions;
        let sid = o.remoteSessionId;
        let stream: AsyncIterable<any> & { controller: AbortController };
        const hosted = !!(o.spec.code_sandbox || o.spec.browser);
        const { images, files } = splitAttachments(o.attachments ?? []);
        const notes: string[] = [];

        if (!sid) {
            // A new session starts its first turn in the same call; files go
            // into its environment from the start.
            const env = environmentFor(o.spec);
            const inline = hosted ? inlineFiles(files, notes) : (files.forEach((f) => notes.push(noSandboxNote(f))), []);
            if (inline.length) env.files = inline;
            stream = await sessions.create({
                agent_id: o.remoteAgentId,
                environment: env as any,
                input: this.input(o, images, [...notes, ...(hosted ? [outputsHint(OUTPUTS_DIR)] : [])]),
                metadata: { app: "owlbot" },
                stream: true,
            }) as any;
        } else {
            if (files.length) notes.push(...await this.addFiles(sid, files, hosted));
            stream = await sessions.events.stream(sid) as any;
            await sessions.events.create(sid, { events: [{ type: "agent.session.input.message", input: this.input(o, images, notes) as any }] });
        }

        const toolsByName = new Map(o.tools.map((t) => [t.name, t]));
        const answered = new Set<string>();
        let turnDone = false;
        let turnId: string | null = null;
        let finished = false;
        // The hosted sandbox/browser can take a while to start; show it as a step.
        let envShown = false;
        // OpenAI going quiet (e.g. an environment that never starts) ends the
        // turn with an error instead of leaving the chat spinning forever.
        let stalled = false;
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        const resetWatchdog = () => {
            clearTimeout(watchdog);
            watchdog = setTimeout(() => { stalled = true; stream.controller.abort(); }, IDLE_TIMEOUT_MS);
        };
        resetWatchdog();
        const onAbort = () => {
            if (sid) void sessions.events.create(sid, { events: [{ type: "agent.session.input.cancel" }] }).catch(() => {});
            stream.controller.abort();
        };
        o.signal.addEventListener("abort", onAbort, { once: true });

        try {
            for await (const ev of stream) {
                resetWatchdog();
                switch (ev.type) {
                    case "agent.session.environment.pending":
                        if (!envShown) {
                            envShown = true;
                            yield { type: "tool_start", id: ENV_STEP, name: o.spec.browser ? "starting browser" : "starting sandbox" };
                        }
                        break;
                    case "agent.session.environment.ready":
                    case "agent.session.environment.connected":
                        if (envShown) {
                            envShown = false;
                            yield { type: "tool_end", id: ENV_STEP, name: o.spec.browser ? "starting browser" : "starting sandbox", output: "ready" };
                        }
                        break;
                    case "agent.session.environment.failed": {
                        const why = ev.environment?.error?.message ?? "OpenAI couldn't start the agent's sandbox.";
                        if (envShown) yield { type: "tool_end", id: ENV_STEP, name: "starting sandbox", output: why, isError: true };
                        yield { type: "error", message: `The agent's ${o.spec.browser ? "browser" : "sandbox"} didn't start: ${why}` };
                        return;
                    }
                    case "agent.session.created":
                        sid = ev.session.id as string;
                        await o.onSession(sid);
                        break;
                    case "agent.session.turn.output_text.delta":
                        if (ev.delta) yield { type: "text", text: ev.delta };
                        break;
                    case "agent.session.turn.item.added": {
                        const t = toolItem(ev.item);
                        if (t) yield { type: "tool_start", id: ev.item.id, name: t.name, input: t.input };
                        break;
                    }
                    case "agent.session.turn.item.done": {
                        const t = toolItem(ev.item);
                        if (t && ev.item.type !== "function_call") {
                            yield { type: "tool_end", id: ev.item.id, name: t.name, output: t.output, isError: ev.item.status === "failed" };
                        }
                        const shot = ev.item?.type === "computer_use_call" ? ev.item.output?.image_url : null;
                        if (typeof shot === "string" && shot.startsWith("data:image/")) yield { type: "screenshot", id: ev.item.id, image: shot };
                        break;
                    }
                    case "agent.session.requires_action": {
                        // Our own functions (knowledge base): run them and answer.
                        for (const action of ev.session?.required_actions ?? []) {
                            // The hosted browser wants permission for a site, or a sign-in.
                            if (action.type === "computer_use_approval_request") {
                                if (answered.has(action.request_id)) continue;
                                answered.add(action.request_id);
                                const req = approvalRequest(action);
                                if (!req) continue;
                                yield { type: "approval_request", request: req };
                                const answer = o.approve ? await o.approve(req) : cancelAnswer(req);
                                await sessions.events.create(sid!, {
                                    events: [{ type: "agent.session.input.computer_use_approval_request_result", request_id: action.request_id, response: approvalResponse(answer) as any }],
                                });
                                yield { type: "approval_resolved", requestId: req.requestId, outcome: outcomeLabel(answer) };
                                continue;
                            }
                            if (action.type !== "function_call" || answered.has(action.call_id)) continue;
                            answered.add(action.call_id);
                            const tool = toolsByName.get(action.name);
                            let output: string;
                            let success = true;
                            try {
                                if (!tool) throw new Error(`Unknown tool "${action.name}"`);
                                const args = typeof action.arguments === "string" ? JSON.parse(action.arguments || "{}") : (action.arguments ?? {});
                                output = await tool.run(args);
                            } catch (err) {
                                output = err instanceof Error ? err.message : String(err);
                                success = false;
                            }
                            await sessions.events.create(sid!, {
                                events: [{
                                    type: "agent.session.input.tool_result",
                                    call_id: action.call_id,
                                    turn_id: action.turn_id,
                                    success,
                                    ...(success ? { output } : { error: output }),
                                }],
                            });
                            yield { type: "tool_end", id: action.call_id, name: action.name, output: short(output), isError: !success };
                        }
                        break;
                    }
                    case "agent.session.turn.completed":
                    case "agent.session.turn.failed":
                    case "agent.session.turn.cancelled": {
                        if (ev.turn?.subagent_id) break; // only the root agent's turn ends ours
                        turnDone = true;
                        turnId = ev.turn_id ?? ev.turn?.id ?? null;
                        const u = ev.usage;
                        if (u) {
                            const cached = u.input_tokens_details?.cached_tokens ?? 0;
                            yield {
                                type: "usage",
                                model: o.spec.model,
                                usage: { input_tokens: Math.max(0, (u.input_tokens ?? 0) - cached), output_tokens: u.output_tokens ?? 0, cache_read_tokens: cached },
                            };
                        }
                        if (ev.type === "agent.session.turn.failed") yield { type: "error", message: ev.turn?.error?.message ?? "The agent's turn failed." };
                        break;
                    }
                    case "error":
                        yield { type: "error", message: ev.error?.message ?? "OpenAI reported an error" };
                        break;
                    case "agent.session.failed":
                        yield { type: "error", message: ev.session?.error ?? "The agent session failed." };
                        return;
                    case "agent.session.idle":
                        if (turnDone) finished = true; // the session starts idle; only stop after our turn
                        break;
                }
                if (finished) break;
            }
        } catch (err) {
            if (!stalled) throw err;
        } finally {
            clearTimeout(watchdog);
            o.signal.removeEventListener("abort", onAbort);
            stream.controller.abort();
        }
        // Files the agent saved in /workspace/outputs during this turn.
        if (finished && turnId && hosted && sid && !o.signal.aborted) yield* this.outputFiles(sid, turnId);
        if (stalled && !o.signal.aborted) {
            if (sid) void sessions.events.create(sid, { events: [{ type: "agent.session.input.cancel" }] }).catch(() => {});
            yield { type: "error", message: `OpenAI sent nothing for ${Math.round(IDLE_TIMEOUT_MS / 60000)} minutes, so the turn was stopped. Try again, or turn off the browser/sandbox if it doesn't need them.` };
        }
    }
}

const ENV_STEP = "environment";
const IDLE_TIMEOUT_MS = Number(process.env.NATIVE_AGENT_IDLE_TIMEOUT_MS) || 5 * 60_000;

// Images go in the message; files go into the sandbox.
function splitAttachments(list: NativeAttachment[]) {
    return {
        images: list.filter((a) => a.kind === "image" && /^image\/(png|jpe?g|gif|webp)$/.test(a.mime)),
        files: list.filter((a) => !(a.kind === "image" && /^image\/(png|jpe?g|gif|webp)$/.test(a.mime))),
    };
}

const noSandboxNote = (f: NativeAttachment) => `[Attached file "${f.filename}" — turn on the agent's code sandbox so it can open files like this]`;

// Files for a new session's environment, within OpenAI's inline limits.
function inlineFiles(files: NativeAttachment[], notes: string[]): any[] {
    const out: any[] = [];
    let total = 0;
    for (const f of files) {
        if (f.data.length > INLINE_MAX || total + f.data.length > INLINE_TOTAL_MAX) {
            notes.push(`[Attached file "${f.filename}" is too large for the sandbox (5 MB each, 10 MB in all)]`);
            continue;
        }
        total += f.data.length;
        const path = `${INPUTS_DIR}${safeName(f.filename)}`;
        out.push({ type: "inline", path, data: f.data.toString("base64") });
        notes.push(`[Attached file "${f.filename}" is at ${path}]`);
    }
    return out;
}

// Tool-ish items worth showing as a card in the chat.
function toolItem(item: any): { name: string; input?: unknown; output?: string } | null {
    switch (item?.type) {
        case "function_call": return { name: item.name, input: item.arguments };
        case "mcp_call": return { name: `${item.server_label}: ${item.name}`, input: item.arguments, output: short(item.output ?? item.error ?? "") };
        case "web_search_call": return { name: "web_search", input: item.action ?? undefined, output: item.status };
        case "command_execution": return { name: "shell", input: { command: item.command }, output: short(item.output ?? "") };
        case "computer_use_call": return { name: "browser", input: item.title ? { step: item.title } : undefined, output: item.title ?? item.status };
        case "create_subagent_call": case "send_subagent_input_call": case "wait_for_subagents_call":
        case "resume_subagent_call": case "interrupt_subagent_call": case "close_subagent_call":
            return { name: item.type.replace(/_call$/, "").replace(/_/g, " "), input: item.arguments ?? undefined, output: item.status };
        // Text, reasoning and tool results aren't steps of their own.
        case "message": case "agent_message": case "reasoning": case "function_call_output": case "computer_use_approval_request_result":
        case undefined: case null:
            return null;
        // Anything new OpenAI adds still shows up as a step.
        default: return { name: String(item.type).replace(/_call$/, "").replace(/_/g, " "), output: item.status };
    }
}

// The browser needs a hosted desktop; the sandbox alone needs a hosted container.
// (Returned as a plain object so files can be added to it.)
function environmentFor(spec: NativeAgentSpec): Record<string, any> {
    if (spec.browser) return { type: "openai_hosted", desktop: { enabled: true } };
    if (spec.code_sandbox) return { type: "openai_hosted" };
    return { type: "none" };
}

function approvalRequest(action: any): ApprovalRequest | null {
    const r = action.request ?? {};
    if (r.type === "browser_origin_access") {
        return { kind: "origin", requestId: action.request_id, origin: String(r.origin ?? ""), reason: r.reason ?? null };
    }
    if (r.type === "browser_authentication") {
        return {
            kind: "signin",
            requestId: action.request_id,
            origin: r.credential_origin ?? null,
            reason: r.reason ?? null,
            fields: (r.fields ?? []).map((f: any) => ({ id: String(f.id), label: String(f.label ?? f.id), required: !!f.required, type: String(f.type ?? "text") })),
            options: (r.options ?? []).map((o: any) => ({ id: String(o.id), label: String(o.label ?? o.id), field_ids: (o.field_ids ?? []).map(String) })),
        };
    }
    return null;
}

function approvalResponse(a: ApprovalAnswer) {
    if (a.kind === "origin") return { type: "browser_origin_access", decision: a.decision };
    if (a.action === "cancel") return { type: "browser_authentication", action: "cancel" };
    return { type: "browser_authentication", action: "submit", fields: a.fields, ...(a.selected_option ? { selected_option: a.selected_option } : {}) };
}

function outcomeLabel(a: ApprovalAnswer): string {
    if (a.kind === "origin") return a.decision === "approve" ? "allowed" : a.decision === "deny" ? "denied" : "cancelled";
    return a.action === "submit" ? "signed in" : "sign-in cancelled";
}

