import { randomUUID } from "node:crypto";
import { IDatabaseAdapter } from "../database/idatabaseadapter";
import { LLMMessage } from "../types/llm_message";
import { Session } from "../types/type";



export type SessionSource = "web" | "whatsapp" | "telegram" | "pipeline" | "api";

export type ApiSessionFilter = { agentId?: string; keyId?: string; since?: string; until?: string };
export type ApiSessionRow = {
    id: string; title: string; agent_id: string | null; native_agent_id: string | null; api_key_id: string | null;
    agent_name: string | null; created_at: Date; updated_at: Date;
};

export class SessionRepository {
    db: IDatabaseAdapter;
    constructor(db: IDatabaseAdapter) {
        this.db = db;
    }

    // `source` records where the chat started: the web app, a messaging app,
    // a workflow ("pipeline") or the SDK / developer API ("api").
    public async createSession(userId: string, source: SessionSource = "web", title?: string) {
        const result = await this.db.query<Session>(
            `INSERT INTO sessions (id, userid, source, title) VALUES ($1, $2, $3, COALESCE($4, 'New Chat')) RETURNING *`,
            [randomUUID(), userId, source, title ?? null]
        );
        return result.rows[0];
    }

    // Scoped to the owner: another user's session id returns nothing, the
    // same as an id that doesn't exist.
    async getSession(id: string, userId: string) {
        const result = await this.db.query<Session>(`SELECT id, title, model, updated_at
                                            FROM sessions
                                            WHERE id = $1 AND userid = $2`, [id, userId]);
        return result.rows[0];

    }
    async updateTitle(id: string, userId: string, title: string) {
        const result = await this.db.query(
            `UPDATE sessions SET title = $1, updated_at = NOW() WHERE id = $2 AND userid = $3 RETURNING id, title, updated_at`,
            [title, id, userId]
        );
        return result.rows[0];
    }

    async getUserSessions(userId: string) {
        const result = await this.db.query<Session>(
            `SELECT s.id, s.title, s.source, s.agent_id, s.native_agent_id,
                    COALESCE(a.icon, na.icon) AS agent_icon, COALESCE(a.name, na.name) AS agent_name,
                    na.provider AS native_provider, s.updated_at, s.pinned_at
             FROM sessions s
             LEFT JOIN agents a ON a.id = s.agent_id
             LEFT JOIN native_agents na ON na.id = s.native_agent_id
             WHERE s.userid = $1 AND s.source NOT IN ('pipeline', 'api')
             ORDER BY s.updated_at DESC`,
            [userId]
        );
        return result.rows;
    }

    // One page of the user's chats, newest activity first, for the "All
    // chats" list on the Search page. Keyset pagination on (updated_at, id):
    // `after` is the cursor_ts/id of the last row of the previous page.
    // cursor_ts is updated_at as text, so it keeps Postgres' microsecond
    // precision (a JS Date would round it and skip or repeat rows).
    async getUserSessionsPage(userId: string, limit: number, after?: { ts: string; id: string }) {
        const params: unknown[] = [userId, limit + 1];
        let cursorSql = "";
        if (after) {
            params.push(after.ts, after.id);
            cursorSql = "AND (s.updated_at, s.id) < ($3::timestamptz, $4::text)";
        }
        const result = await this.db.query<Session & { cursor_ts: string }>(
            `SELECT s.id, s.title, s.source, s.agent_id, s.native_agent_id,
                    COALESCE(a.icon, na.icon) AS agent_icon, COALESCE(a.name, na.name) AS agent_name,
                    na.provider AS native_provider, s.updated_at, s.pinned_at, s.updated_at::text AS cursor_ts
             FROM sessions s
             LEFT JOIN agents a ON a.id = s.agent_id
             LEFT JOIN native_agents na ON na.id = s.native_agent_id
             WHERE s.userid = $1 AND s.source NOT IN ('pipeline', 'api') ${cursorSql}
             ORDER BY s.updated_at DESC, s.id DESC
             LIMIT $2`,
            params
        );
        const rows = result.rows;
        const hasMore = rows.length > limit;
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        return {
            sessions: page.map(({ cursor_ts: _c, ...s }) => s),
            next: hasMore && last ? { ts: last.cursor_ts, id: last.id } : null,
        };
    }

    // ── SDK conversations (source "api") ──

    async setApiKey(sessionId: string, keyId: string): Promise<void> {
        await this.db.query(`UPDATE sessions SET api_key_id = $2 WHERE id = $1`, [sessionId, keyId]);
    }

    // Newest first; `after` is the previous page's last cursor (as above).
    async apiSessionsPage(userId: string, o: ApiSessionFilter & { limit: number; after?: { ts: string; id: string } }) {
        const params: unknown[] = [userId, o.limit + 1];
        const where: string[] = [];
        // Each "?" in a condition is that condition's one value.
        const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replaceAll("?", `$${params.length}`)); };
        if (o.after) {
            params.push(o.after.ts, o.after.id);
            where.push(`(s.updated_at, s.id) < ($${params.length - 1}::timestamptz, $${params.length}::text)`);
        }
        if (o.agentId) add("(s.agent_id = ? OR s.native_agent_id = ?)", o.agentId);
        if (o.keyId) add("s.api_key_id = ?", o.keyId);
        if (o.since) add("s.updated_at >= ?::timestamptz", o.since);
        if (o.until) add("s.created_at < ?::timestamptz", o.until);
        const result = await this.db.query<ApiSessionRow & { cursor_ts: string }>(
            `SELECT s.id, s.title, s.agent_id, s.native_agent_id, s.api_key_id, s.created_at, s.updated_at,
                    COALESCE(a.name, na.name) AS agent_name, s.updated_at::text AS cursor_ts
             FROM sessions s
             LEFT JOIN agents a ON a.id = s.agent_id
             LEFT JOIN native_agents na ON na.id = s.native_agent_id
             WHERE s.userid = $1 AND s.source = 'api' ${where.map((w) => `AND ${w}`).join(" ")}
             ORDER BY s.updated_at DESC, s.id DESC
             LIMIT $2`,
            params
        );
        const rows = result.rows;
        const page = rows.slice(0, o.limit);
        const last = page[page.length - 1];
        return {
            sessions: page.map(({ cursor_ts: _c, ...s }) => s),
            next: rows.length > o.limit && last ? { ts: last.cursor_ts, id: last.id } : null,
        };
    }

    async apiSession(userId: string, id: string): Promise<ApiSessionRow | null> {
        const result = await this.db.query<ApiSessionRow>(
            `SELECT s.id, s.title, s.agent_id, s.native_agent_id, s.api_key_id, s.created_at, s.updated_at,
                    COALESCE(a.name, na.name) AS agent_name
             FROM sessions s
             LEFT JOIN agents a ON a.id = s.agent_id
             LEFT JOIN native_agents na ON na.id = s.native_agent_id
             WHERE s.id = $1 AND s.userid = $2 AND s.source = 'api'`,
            [id, userId]
        );
        return result.rows[0] ?? null;
    }

    // Pins (favourites) or unpins a chat. Doesn't touch updated_at, so pinning
    // doesn't move it in Recents. Returns null if it isn't this user's chat.
    async setPinned(sessionId: string, userId: string, pinned: boolean): Promise<{ id: string; pinned_at: Date | null } | null> {
        const result = await this.db.query<{ id: string; pinned_at: Date | null }>(
            `UPDATE sessions SET pinned_at = CASE WHEN $3 THEN COALESCE(pinned_at, now()) ELSE NULL END
             WHERE id = $1 AND userid = $2 RETURNING id, pinned_at`,
            [sessionId, userId, pinned]
        );
        return result.rows[0] ?? null;
    }

    async countPinned(userId: string): Promise<number> {
        const result = await this.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM sessions WHERE userid = $1 AND pinned_at IS NOT NULL`, [userId]);
        return result.rows[0]?.n ?? 0;
    }

    async getSessionMessages(sessionId: string, userId: string) {
        const result = await this.db.query(
            `SELECT m.* FROM chat_messages m
             JOIN sessions s ON s.id = m.session_id
             WHERE m.session_id = $1 AND s.userid = $2
             ORDER BY m.id ASC`,
            [sessionId, userId]
        );
        return result.rows;
    }



    // chat_messages rows go with it via ON DELETE CASCADE.
    async deleteSession(sessionId: string, userId: string): Promise<void> {
        const result = await this.db.query(
            `DELETE FROM sessions WHERE id = $1 AND userid = $2`,
            [sessionId, userId]
        );
        if (result.rowCount === 0) {
            throw new Error("Session not found or not owned by user");
        }
    }

    // True when a code interpreter container appears in one of this user's
    // chats: assistant messages keep { type: "code_interpreter", container_id }
    // parts, or carry it only on the part's files when the call's own id
    // arrived late. Exact match through JSONB containment (uses the GIN index).
    async ownsContainer(userId: string, containerId: string): Promise<boolean> {
        const result = await this.db.query(
            `SELECT 1 FROM chat_messages m
             JOIN sessions s ON s.id = m.session_id
             WHERE s.userid = $1 AND (m.content @> $2::jsonb OR m.content @> $3::jsonb)
             LIMIT 1`,
            [userId, JSON.stringify([{ container_id: containerId }]), JSON.stringify([{ files: [{ container_id: containerId }] }])]
        );
        return result.rows.length > 0;
    }

    async getOrCreateSession(userId: string, sessionId?: string) {
        if (sessionId) {
            const existing = await this.getSession(sessionId, userId);
            if (existing) return existing;
        }
        return this.createSession(userId);
    }
}