import type { ApiSessionFilter, ApiSessionRow } from "../repository/sessiopn_repository";
import type { LLMMessage } from "../types/llm_message";

// History of SDK conversations (sessions with source "api"): list, read,
// export and delete. Used by the SDK (/api/sdk/conversations, with an API
// key) and the Developer API page (/api/sdk-history, signed in).

export type TranscriptMessage = {
    role: "user" | "assistant" | "tool";
    text: string;
    created_at: string | null;
    // assistant replies
    model?: string;
    usage?: Record<string, unknown>;
    // tool steps (only when asked for)
    tool?: { name: string; arguments?: unknown; output?: unknown };
    files?: { id: string; filename: string; kind: string; size: number }[];
};

export type ConversationSummary = {
    id: string;
    title: string;
    agent: { id: string; type: "agent" | "provider_agent"; name: string | null } | null;
    api_key_id: string | null;
    created_at: string;
    updated_at: string;
};

export type Conversation = ConversationSummary & { messages: TranscriptMessage[] };
export type ExportFormat = "json" | "jsonl" | "csv" | "md";

const PAGE_MAX = 100;
// One export reads at most this many conversations (newest first).
export const EXPORT_MAX_CONVERSATIONS = 2000;

export class HistoryError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
    }
}

type Deps = {
    sessions: {
        apiSessionsPage(userId: string, o: ApiSessionFilter & { limit: number; after?: { ts: string; id: string } }): Promise<{ sessions: ApiSessionRow[]; next: { ts: string; id: string } | null }>;
        apiSession(userId: string, id: string): Promise<ApiSessionRow | null>;
    };
    messages: { loadMessages(sessionId: string, userId?: string): Promise<LLMMessage[]>; deleteSession(sessionId: string, userId: string): Promise<void> };
};

export type ListOptions = ApiSessionFilter & { limit?: number; cursor?: string };

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

const summary = (s: ApiSessionRow): ConversationSummary => ({
    id: s.id,
    title: s.title,
    agent: s.native_agent_id
        ? { id: s.native_agent_id, type: "provider_agent", name: s.agent_name }
        : s.agent_id ? { id: s.agent_id, type: "agent", name: s.agent_name } : null,
    api_key_id: s.api_key_id,
    created_at: iso(s.created_at)!,
    updated_at: iso(s.updated_at)!,
});

// Cursors are opaque to callers: base64url of "<updated_at>|<id>".
const encodeCursor = (c: { ts: string; id: string } | null) => (c ? Buffer.from(`${c.ts}|${c.id}`).toString("base64url") : null);
function decodeCursor(raw?: string): { ts: string; id: string } | undefined {
    if (!raw) return undefined;
    const [ts, id] = Buffer.from(raw, "base64url").toString("utf8").split("|");
    if (!ts || !id || Number.isNaN(Date.parse(ts))) throw new HistoryError("That cursor isn't valid — use next_cursor from the previous page.");
    return { ts, id };
}

function dateParam(v: unknown, name: string): string | undefined {
    if (v === undefined || v === null || v === "") return undefined;
    const t = Date.parse(String(v));
    if (Number.isNaN(t)) throw new HistoryError(`"${name}" must be a date, e.g. 2026-12-01 or 2026-12-01T10:00:00Z.`);
    return new Date(t).toISOString();
}

export function parseFilters(q: Record<string, unknown>): ApiSessionFilter {
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 100) : undefined);
    return { agentId: str(q.agent), keyId: str(q.api_key), since: dateParam(q.since, "since"), until: dateParam(q.until, "until") };
}

const partText = (p: any): string => {
    if (!p || typeof p !== "object") return "";
    if ((p.type === "text" || p.type === "input_text" || p.type === "output_text") && typeof p.text === "string") return p.text;
    if (p.type === "input_base64_image" || p.type === "input_url_image" || p.type === "image") return "[image]";
    if (p.type === "input_file") return `[file: ${p.fileName ?? p.file_id ?? "attachment"}]`;
    return "";
};

const parseJson = (v: unknown) => {
    if (typeof v !== "string") return v;
    try { return JSON.parse(v); } catch { return v; }
};

// Stored rows (messages, tool calls and their outputs) → a readable transcript.
// Tool steps are left out unless asked for; files a tool made stay on the
// assistant reply that follows them.
export function toTranscript(rows: LLMMessage[], includeTools = false): TranscriptMessage[] {
    const out: TranscriptMessage[] = [];
    const names = new Map<string, string>();
    const steps = new Map<string, TranscriptMessage>();
    let pendingFiles: NonNullable<TranscriptMessage["files"]> = [];
    for (const m of rows as any[]) {
        if (m.role === "tool_call") {
            names.set(String(m.tool_call_id), String(m.name));
            if (includeTools) {
                const step: TranscriptMessage = { role: "tool", text: "", created_at: iso(m.createdAt), tool: { name: String(m.name), arguments: parseJson(m.arguments) } };
                steps.set(String(m.tool_call_id), step);
                out.push(step);
            }
            continue;
        }
        if (m.role === "tool_call_output") {
            const output = parseJson(m.output);
            const f = (output as any)?.generated_file;
            if (f && typeof f.id === "string") pendingFiles.push({ id: f.id, filename: String(f.filename), kind: String(f.kind), size: Number(f.size) || 0 });
            if (includeTools) {
                const call = steps.get(String(m.tool_call_id));
                if (call?.tool) call.tool.output = output;
                else out.push({ role: "tool", text: "", created_at: iso(m.createdAt), tool: { name: names.get(String(m.tool_call_id)) ?? "tool", output } });
            }
            continue;
        }
        if (m.role !== "user" && m.role !== "assistant") continue;
        const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map(partText).filter(Boolean).join("\n") : "";
        if (!text && m.role === "user") continue;
        const msg: TranscriptMessage = { role: m.role, text, created_at: iso(m.createdAt) };
        if (m.role === "assistant") {
            const usage = m.metadata?.usage;
            if (usage?.model) msg.model = String(usage.model);
            if (usage) msg.usage = usage;
            if (pendingFiles.length) { msg.files = pendingFiles; pendingFiles = []; }
        }
        out.push(msg);
    }
    // Files from the last tool steps with no reply after them.
    if (pendingFiles.length) out.push({ role: "assistant", text: "", created_at: null, files: pendingFiles });
    return out;
}

export function toMarkdown(c: Conversation): string {
    const lines = [`# ${c.title || "Conversation"}`, ""];
    lines.push(`- Conversation: \`${c.id}\``);
    if (c.agent) lines.push(`- Agent: ${c.agent.name ?? c.agent.id} (${c.agent.type === "provider_agent" ? "provider agent" : "agent"})`);
    lines.push(`- Started: ${c.created_at}`, `- Last message: ${c.updated_at}`, "");
    for (const m of c.messages) {
        if (m.role === "tool") {
            lines.push(`> 🔧 **${m.tool?.name}**${m.tool?.output !== undefined ? " — done" : ""}`, "");
            continue;
        }
        const who = m.role === "user" ? "You" : c.agent?.name ?? m.model ?? "Assistant";
        lines.push(`## ${who}${m.created_at ? ` · ${m.created_at}` : ""}`, "", m.text || "_(no text)_", "");
        for (const f of m.files ?? []) lines.push(`- 📎 ${f.filename} (file id \`${f.id}\`)`);
        if (m.files?.length) lines.push("");
    }
    return lines.join("\n");
}

const csvCell = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    // Leading = + - @ would run as a formula in Excel.
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export const CSV_HEADER = ["conversation_id", "conversation_title", "agent", "created_at", "role", "model", "text", "files"];
export function csvRows(c: Conversation): string[] {
    return c.messages.filter((m) => m.role !== "tool").map((m) => [
        c.id, c.title, c.agent?.name ?? "", m.created_at ?? "", m.role, m.model ?? "", m.text, (m.files ?? []).map((f) => f.filename).join("; "),
    ].map(csvCell).join(","));
}

export class ApiHistory {
    // Puts back what the privacy router masked (set from main.ts).
    reveal?: (sessionId: string, userId: string, rows: LLMMessage[]) => Promise<LLMMessage[]>;

    constructor(private deps: Deps) {}

    private async rows(sessionId: string, userId: string): Promise<LLMMessage[]> {
        const rows = await this.deps.messages.loadMessages(sessionId, userId);
        return this.reveal ? this.reveal(sessionId, userId, rows) : rows;
    }

    async list(userId: string, o: ListOptions = {}) {
        const limit = Math.min(PAGE_MAX, Math.max(1, Math.round(Number(o.limit) || 20)));
        const page = await this.deps.sessions.apiSessionsPage(userId, { ...o, limit, after: decodeCursor(o.cursor) });
        return { conversations: page.sessions.map(summary), next_cursor: encodeCursor(page.next) };
    }

    async get(userId: string, id: string, includeTools = false): Promise<Conversation> {
        const s = await this.deps.sessions.apiSession(userId, id);
        if (!s) throw new HistoryError("Conversation not found.", 404);
        return { ...summary(s), messages: toTranscript(await this.rows(id, userId), includeTools) };
    }

    async delete(userId: string, id: string): Promise<void> {
        if (!(await this.deps.sessions.apiSession(userId, id))) throw new HistoryError("Conversation not found.", 404);
        await this.deps.messages.deleteSession(id, userId);
    }

    // Every matching conversation, newest first, one at a time (so a big
    // export never sits in memory at once).
    async *each(userId: string, filters: ApiSessionFilter, includeTools = false): AsyncGenerator<Conversation> {
        let after: { ts: string; id: string } | undefined;
        let count = 0;
        while (count < EXPORT_MAX_CONVERSATIONS) {
            const page = await this.deps.sessions.apiSessionsPage(userId, { ...filters, limit: Math.min(50, EXPORT_MAX_CONVERSATIONS - count), after });
            for (const s of page.sessions) {
                count++;
                yield { ...summary(s), messages: toTranscript(await this.rows(s.id, userId), includeTools) };
            }
            if (!page.next) return;
            after = page.next;
        }
    }

    // Writes an export in the chosen format, piece by piece.
    async export(userId: string, format: ExportFormat, filters: ApiSessionFilter, write: (chunk: string) => void, includeTools = false): Promise<void> {
        if (format === "csv") {
            write(CSV_HEADER.join(",") + "\r\n");
            for await (const c of this.each(userId, filters, includeTools)) for (const row of csvRows(c)) write(row + "\r\n");
        } else if (format === "jsonl") {
            for await (const c of this.each(userId, filters, includeTools)) write(JSON.stringify(c) + "\n");
        } else if (format === "md") {
            let first = true;
            for await (const c of this.each(userId, filters, includeTools)) { write((first ? "" : "\n\n---\n\n") + toMarkdown(c)); first = false; }
        } else {
            write(`{"exported_at":${JSON.stringify(new Date().toISOString())},"conversations":[`);
            let first = true;
            for await (const c of this.each(userId, filters, includeTools)) { write((first ? "" : ",") + JSON.stringify(c)); first = false; }
            write("]}");
        }
    }
}

export const EXPORT_TYPES: Record<ExportFormat, { mime: string; ext: string }> = {
    json: { mime: "application/json; charset=utf-8", ext: "json" },
    jsonl: { mime: "application/x-ndjson; charset=utf-8", ext: "jsonl" },
    csv: { mime: "text/csv; charset=utf-8", ext: "csv" },
    md: { mime: "text/markdown; charset=utf-8", ext: "md" },
};

export function exportFormat(raw: unknown): ExportFormat {
    const f = String(raw ?? "json").toLowerCase();
    if (f === "json" || f === "jsonl" || f === "csv" || f === "md") return f;
    throw new HistoryError("format must be json, jsonl, csv or md.");
}
