import { PendingAnswers } from "../../infra/pending_answers";
import type { ToolDefinition } from "../../types/type";

// Tools that run on the SDK caller's own machine (e.g. owlbot-code reading
// and editing files in a project). The caller declares them with the
// request; the model calls them like any tool; the server sends a
// `client_tool_request` into the stream and waits for the caller to POST the
// result to /api/sdk/tool-results/:id. The server never runs them.

export const MAX_CLIENT_TOOLS = 32;
// The model sees at most this much of one result.
export const MAX_CLIENT_OUTPUT = 60_000;
// How long a call may wait for the caller (they may be asked to approve it).
export const CLIENT_TOOL_WAIT_MS = 30 * 60_000;

export type ClientToolSpec = { name: string; description: string; parameters: ToolDefinition["parameters"]; parallel?: boolean };

export type ClientToolResult =
    | { status: "ok"; output: unknown }
    | { status: "error"; message: string }
    | { status: "expired" }
    | { status: "cancelled" };

export class ClientToolError extends Error {
    constructor(message: string, public readonly status = 400) {
        super(message);
    }
}

const NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

// The `tools` of an SDK request → specs. Throws ClientToolError on bad input.
export function parseClientTools(raw: unknown): ClientToolSpec[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new ClientToolError("\"tools\" must be a list of { name, description, parameters }.");
    if (raw.length > MAX_CLIENT_TOOLS) throw new ClientToolError(`Send at most ${MAX_CLIENT_TOOLS} tools.`);
    const seen = new Set<string>();
    return raw.map((t: any) => {
        const name = typeof t?.name === "string" ? t.name : "";
        if (!NAME.test(name)) throw new ClientToolError(`Tool names must be letters, digits, _ or - (up to 64), starting with a letter: "${String(t?.name ?? "")}".`);
        if (seen.has(name)) throw new ClientToolError(`Two tools are called "${name}".`);
        seen.add(name);
        const description = typeof t.description === "string" ? t.description.slice(0, 4_000) : "";
        const p = t.parameters ?? { type: "object", properties: {}, required: [] };
        if (p?.type !== "object" || (p.properties !== undefined && (typeof p.properties !== "object" || Array.isArray(p.properties)))) {
            throw new ClientToolError(`"${name}".parameters must be a JSON Schema object: { type: "object", properties, required }.`);
        }
        if (JSON.stringify(p).length > 20_000) throw new ClientToolError(`"${name}".parameters is too large.`);
        return {
            name, description,
            parameters: { type: "object", properties: p.properties ?? {}, required: Array.isArray(p.required) ? p.required.filter((r: unknown) => typeof r === "string") : [] },
            ...(t.parallel === true ? { parallel: true } : {}),
        };
    });
}

// The caller's answer → a result. Throws ClientToolError on bad input.
export function parseClientResult(body: any): ClientToolResult {
    if (typeof body?.error === "string") return { status: "error", message: body.error.slice(0, 2_000) };
    if (!body || !("output" in body)) throw new ClientToolError("Send { output } or { error }.");
    return { status: "ok", output: body.output };
}

const shorten = (output: unknown): unknown => {
    const text = typeof output === "string" ? output : JSON.stringify(output ?? null);
    if (text.length <= MAX_CLIENT_OUTPUT) return output;
    const head = Math.floor(MAX_CLIENT_OUTPUT * 0.3);
    return `${text.slice(0, head)}\n…[${text.length - MAX_CLIENT_OUTPUT} characters omitted]…\n${text.slice(-(MAX_CLIENT_OUTPUT - head))}`;
};

export class ClientToolBroker {
    private answers = new PendingAnswers<ClientToolResult>("client-tool", { expired: { status: "expired" }, cancelled: { status: "cancelled" } });

    // Server-side stand-ins for the caller's tools: each call is sent to the
    // caller and waits for its answer.
    toolsFor(userId: string, specs: ClientToolSpec[]): ToolDefinition[] {
        return specs.map((spec) => ({
            name: spec.name,
            description: spec.description,
            parameters: spec.parameters,
            ...(spec.parallel ? { parallel: true } : {}),
            execute: async (args, ctx) => {
                if (!ctx.emit) throw new Error(`"${spec.name}" runs on the caller's machine and needs a live stream.`);
                const { id, answer } = this.answers.open(userId, CLIENT_TOOL_WAIT_MS, ctx.signal);
                ctx.emit({ type: "client_tool_request", request: { id, name: spec.name, arguments: args ?? {} } });
                const r = await answer;
                switch (r.status) {
                    case "ok": return shorten(r.output);
                    // { error: true } so the loop guard counts repeated failures.
                    case "error": return { error: true, message: r.message };
                    case "expired": return { error: true, message: "The caller didn't answer in time." };
                    case "cancelled": return { error: true, message: "The run was stopped." };
                }
            },
        }));
    }

    async answer(userId: string, id: string, body: unknown): Promise<void> {
        const result = parseClientResult(body);
        if (!(await this.answers.settle(userId, id, result))) throw new ClientToolError("This tool call has expired or was already answered.", 404);
    }

    get size(): number {
        return this.answers.size;
    }
}
