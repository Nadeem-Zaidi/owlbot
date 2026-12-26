import { randomUUID } from "node:crypto";
import { IDatabaseAdapter } from "../database/idatabaseadapter";
import { AgentCodeFunctionRow, AgentFunctionRow, CodeFunctionInput, FunctionInput } from "./agent_repository";

export type NativeProvider = "anthropic" | "openai" | "deepseek";

export type NativeMcpServer = { name: string; url: string };

// Our copy of an agent that lives in Claude Managed Agents or the OpenAI
// Agents API (remote_agent_id points at the provider's object), or a
// DeepSeek agent, which runs in this server's loop (remote_agent_id is a
// local placeholder).
export interface NativeAgentRow {
    id: string;
    user_id: string;
    provider: NativeProvider;
    remote_agent_id: string | null;
    remote_version: number | null;
    name: string;
    icon: string;
    description: string;
    instructions: string;
    model: string;
    web_search: boolean;
    code_sandbox: boolean;
    knowledge_base: boolean;
    browser: boolean;          // OpenAI computer use (hosted browser)
    mcp_servers: NativeMcpServer[];
    // Made in the provider's console and linked here: never changed or
    // deleted on the provider's side by Owl Bot.
    imported: boolean;
    // The user's own API key (user_llm_keys.id) the agent runs on; null = the
    // server's provider account. A removed key is an error, never a switch
    // to the server's account.
    key_id: string | null;
    created_at: Date;
    updated_at: Date;
}

export type NativeAgentInput = Pick<NativeAgentRow,
    "provider" | "name" | "icon" | "description" | "instructions" | "model" | "web_search" | "code_sandbox" | "knowledge_base" | "browser" | "mcp_servers">;

export class NativeAgentRepository {
    constructor(private db: IDatabaseAdapter) {}

    async list(userId: string): Promise<(NativeAgentRow & { function_count: number; code_function_count: number })[]> {
        const { rows } = await this.db.query<NativeAgentRow & { function_count: number; code_function_count: number }>(
            `SELECT a.*,
                    (SELECT count(*)::int FROM native_agent_functions f WHERE f.agent_id = a.id) AS function_count,
                    (SELECT count(*)::int FROM native_agent_code_functions c WHERE c.agent_id = a.id) AS code_function_count
             FROM native_agents a WHERE a.user_id = $1 ORDER BY a.updated_at DESC`, [userId]);
        return rows;
    }

    async get(id: string, userId: string): Promise<NativeAgentRow | null> {
        const { rows } = await this.db.query<NativeAgentRow>(
            `SELECT * FROM native_agents WHERE id = $1 AND user_id = $2`, [id, userId]);
        return rows[0] ?? null;
    }

    async create(userId: string, a: NativeAgentInput, remoteId: string, remoteVersion: number | null, imported = false, keyId: string | null = null): Promise<NativeAgentRow> {
        const { rows } = await this.db.query<NativeAgentRow>(
            `INSERT INTO native_agents (id, user_id, provider, remote_agent_id, remote_version, name, icon, description, instructions, model, web_search, code_sandbox, knowledge_base, mcp_servers, browser, imported, key_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
            [randomUUID(), userId, a.provider, remoteId, remoteVersion, a.name, a.icon, a.description, a.instructions, a.model,
                a.web_search, a.code_sandbox, a.knowledge_base, JSON.stringify(a.mcp_servers), a.browser, imported, keyId]
        );
        return rows[0];
    }

    // Whether this provider agent is already linked — by anyone, or (userId
    // given) by that user.
    async findByRemote(provider: NativeProvider, remoteId: string, userId?: string): Promise<NativeAgentRow | null> {
        const { rows } = await this.db.query<NativeAgentRow>(
            `SELECT * FROM native_agents WHERE provider = $1 AND remote_agent_id = $2 AND ($3::text IS NULL OR user_id = $3) LIMIT 1`,
            [provider, remoteId, userId ?? null]);
        return rows[0] ?? null;
    }

    async update(id: string, userId: string, a: Omit<NativeAgentInput, "provider">, remoteVersion: number | null): Promise<NativeAgentRow | null> {
        const { rows } = await this.db.query<NativeAgentRow>(
            `UPDATE native_agents SET name=$3, icon=$4, description=$5, instructions=$6, model=$7, web_search=$8, code_sandbox=$9,
                    knowledge_base=$10, mcp_servers=$11, remote_version=$12, browser=$13, updated_at=now()
             WHERE id=$1 AND user_id=$2 RETURNING *`,
            [id, userId, a.name, a.icon, a.description, a.instructions, a.model, a.web_search, a.code_sandbox, a.knowledge_base,
                JSON.stringify(a.mcp_servers), remoteVersion, a.browser]
        );
        return rows[0] ?? null;
    }

    // The agent now runs on another account (the server's or one of the
    // user's keys) with a new provider copy. Its chats' provider sessions
    // belonged to the old account, so they're forgotten: the next message in
    // each chat starts a new one.
    async moveAccount(id: string, userId: string, a: Omit<NativeAgentInput, "provider">, keyId: string | null, remoteId: string, remoteVersion: number | null): Promise<NativeAgentRow | null> {
        // One statement, so the move and the forgotten sessions go together.
        const { rows } = await this.db.query<NativeAgentRow>(
            `WITH moved AS (
                UPDATE native_agents SET name=$3, icon=$4, description=$5, instructions=$6, model=$7, web_search=$8, code_sandbox=$9,
                       knowledge_base=$10, mcp_servers=$11, browser=$12, key_id=$13, remote_agent_id=$14, remote_version=$15, updated_at=now()
                WHERE id=$1 AND user_id=$2 AND imported = false RETURNING *
             ), cleared AS (
                UPDATE sessions SET remote_session_id = NULL WHERE native_agent_id IN (SELECT id FROM moved)
             )
             SELECT * FROM moved`,
            [id, userId, a.name, a.icon, a.description, a.instructions, a.model, a.web_search, a.code_sandbox, a.knowledge_base,
                JSON.stringify(a.mcp_servers), a.browser, keyId, remoteId, remoteVersion]
        );
        return rows[0] ?? null;
    }

    async delete(id: string, userId: string): Promise<boolean> {
        const r = await this.db.query(`DELETE FROM native_agents WHERE id = $1 AND user_id = $2`, [id, userId]);
        return r.rowCount > 0;
    }

    async setRemoteVersion(id: string, version: number | null): Promise<void> {
        await this.db.query(`UPDATE native_agents SET remote_version = COALESCE($2, remote_version), updated_at = now() WHERE id = $1`, [id, version]);
    }

    // ── HTTP functions (same shape as agent_functions) ──
    async listFunctions(agentId: string): Promise<AgentFunctionRow[]> {
        const { rows } = await this.db.query<AgentFunctionRow>(`SELECT * FROM native_agent_functions WHERE agent_id=$1 ORDER BY created_at`, [agentId]);
        return rows;
    }

    async getFunction(agentId: string, id: string): Promise<AgentFunctionRow | null> {
        const { rows } = await this.db.query<AgentFunctionRow>(`SELECT * FROM native_agent_functions WHERE agent_id=$1 AND id=$2`, [agentId, id]);
        return rows[0] ?? null;
    }

    async createFunction(agentId: string, f: FunctionInput): Promise<AgentFunctionRow> {
        const { rows } = await this.db.query<AgentFunctionRow>(
            `INSERT INTO native_agent_functions (id, agent_id, name, description, method, url, parameters, headers, enabled)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            [randomUUID(), agentId, f.name, f.description, f.method, f.url, JSON.stringify(f.parameters), JSON.stringify(f.headers), f.enabled]
        );
        return rows[0];
    }

    async updateFunction(agentId: string, id: string, f: FunctionInput): Promise<AgentFunctionRow | null> {
        const { rows } = await this.db.query<AgentFunctionRow>(
            `UPDATE native_agent_functions SET name=$3, description=$4, method=$5, url=$6, parameters=$7, headers=$8, enabled=$9
             WHERE agent_id=$1 AND id=$2 RETURNING *`,
            [agentId, id, f.name, f.description, f.method, f.url, JSON.stringify(f.parameters), JSON.stringify(f.headers), f.enabled]
        );
        return rows[0] ?? null;
    }

    async deleteFunction(agentId: string, id: string): Promise<boolean> {
        const r = await this.db.query(`DELETE FROM native_agent_functions WHERE agent_id=$1 AND id=$2`, [agentId, id]);
        return r.rowCount > 0;
    }

    // ── code functions (same shape as agent_code_functions) ──
    async listCodeFunctions(agentId: string): Promise<AgentCodeFunctionRow[]> {
        const { rows } = await this.db.query<AgentCodeFunctionRow>(`SELECT * FROM native_agent_code_functions WHERE agent_id=$1 ORDER BY created_at`, [agentId]);
        return rows;
    }

    async getCodeFunction(agentId: string, id: string): Promise<AgentCodeFunctionRow | null> {
        const { rows } = await this.db.query<AgentCodeFunctionRow>(`SELECT * FROM native_agent_code_functions WHERE agent_id=$1 AND id=$2`, [agentId, id]);
        return rows[0] ?? null;
    }

    async createCodeFunction(agentId: string, f: CodeFunctionInput): Promise<AgentCodeFunctionRow> {
        const { rows } = await this.db.query<AgentCodeFunctionRow>(
            `INSERT INTO native_agent_code_functions (id, agent_id, name, description, code, parameters, secrets, timeout_ms, enabled)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            [randomUUID(), agentId, f.name, f.description, f.code, JSON.stringify(f.parameters), JSON.stringify(f.secrets), f.timeout_ms, f.enabled]
        );
        return rows[0];
    }

    async updateCodeFunction(agentId: string, id: string, f: CodeFunctionInput): Promise<AgentCodeFunctionRow | null> {
        const { rows } = await this.db.query<AgentCodeFunctionRow>(
            `UPDATE native_agent_code_functions SET name=$3, description=$4, code=$5, parameters=$6, secrets=$7, timeout_ms=$8, enabled=$9, updated_at=now()
             WHERE agent_id=$1 AND id=$2 RETURNING *`,
            [agentId, id, f.name, f.description, f.code, JSON.stringify(f.parameters), JSON.stringify(f.secrets), f.timeout_ms, f.enabled]
        );
        return rows[0] ?? null;
    }

    async deleteCodeFunction(agentId: string, id: string): Promise<boolean> {
        const r = await this.db.query(`DELETE FROM native_agent_code_functions WHERE agent_id=$1 AND id=$2`, [agentId, id]);
        return r.rowCount > 0;
    }

    // ── which provider's agents are switched on ──
    async activeProvider(userId: string): Promise<NativeProvider | null> {
        const { rows } = await this.db.query<{ native_provider: NativeProvider | null }>(
            `SELECT native_provider FROM user_settings WHERE user_id = $1`, [userId]);
        return rows[0]?.native_provider ?? null;
    }

    async setActiveProvider(userId: string, provider: NativeProvider): Promise<void> {
        await this.db.query(
            `INSERT INTO user_settings (user_id, native_provider) VALUES ($1, $2)
             ON CONFLICT (user_id) DO UPDATE SET native_provider = EXCLUDED.native_provider, updated_at = now()`,
            [userId, provider]
        );
    }

    // ── chats ──
    async sessionLink(sessionId: string, userId: string): Promise<{ native_agent_id: string | null; remote_session_id: string | null; agent_id: string | null; has_messages: boolean } | null> {
        const { rows } = await this.db.query<{ native_agent_id: string | null; remote_session_id: string | null; agent_id: string | null; has_messages: boolean }>(
            `SELECT s.native_agent_id, s.remote_session_id, s.agent_id,
                    EXISTS (SELECT 1 FROM chat_messages m WHERE m.session_id = s.id) AS has_messages
             FROM sessions s WHERE s.id = $1 AND s.userid = $2`,
            [sessionId, userId]
        );
        return rows[0] ?? null;
    }

    async attachSession(sessionId: string, userId: string, nativeAgentId: string): Promise<void> {
        await this.db.query(
            `UPDATE sessions SET native_agent_id = $3 WHERE id = $1 AND userid = $2 AND native_agent_id IS NULL AND agent_id IS NULL`,
            [sessionId, userId, nativeAgentId]
        );
    }

    async setRemoteSession(sessionId: string, remoteSessionId: string): Promise<void> {
        await this.db.query(`UPDATE sessions SET remote_session_id = $2 WHERE id = $1`, [sessionId, remoteSessionId]);
    }

    // Remote session ids of an agent's chats, so they can be cleaned up on delete.
    async remoteSessions(nativeAgentId: string): Promise<string[]> {
        const { rows } = await this.db.query<{ remote_session_id: string }>(
            `SELECT remote_session_id FROM sessions WHERE native_agent_id = $1 AND remote_session_id IS NOT NULL`, [nativeAgentId]);
        return rows.map((r) => r.remote_session_id);
    }

    // ── a chat's file workspace (DeepSeek agents' file tools) ──
    // Callers check ownership of the chat first; these only enforce limits.
    async listFiles(sessionId: string): Promise<{ path: string; size: number; updated_at: Date }[]> {
        const { rows } = await this.db.query<{ path: string; size: number; updated_at: Date }>(
            `SELECT path, octet_length(content)::int AS size, updated_at FROM native_session_files WHERE session_id = $1 ORDER BY path`, [sessionId]);
        return rows;
    }

    async readFile(sessionId: string, path: string): Promise<string | null> {
        const { rows } = await this.db.query<{ content: string }>(
            `SELECT content FROM native_session_files WHERE session_id = $1 AND path = $2`, [sessionId, path]);
        return rows[0]?.content ?? null;
    }

    // Writes a file unless that would pass the chat's file count or size cap.
    // Checked and written in one statement, so parallel writes can't both slip under.
    async writeFile(sessionId: string, path: string, content: string, limits: { maxFiles: number; maxTotalBytes: number }): Promise<"ok" | "too_many_files" | "too_large"> {
        const { rows } = await this.db.query<{ outcome: string }>(
            `WITH others AS (
               SELECT count(*)::int AS n, COALESCE(sum(octet_length(content)), 0)::bigint AS bytes
               FROM native_session_files WHERE session_id = $1 AND path <> $2
             ), ins AS (
               INSERT INTO native_session_files (session_id, path, content)
               SELECT $1, $2, $3 FROM others WHERE others.n < $4 AND others.bytes + octet_length($3) <= $5
               ON CONFLICT (session_id, path) DO UPDATE SET content = EXCLUDED.content, updated_at = now()
               RETURNING 1
             )
             SELECT CASE WHEN EXISTS (SELECT 1 FROM ins) THEN 'ok'
                         WHEN (SELECT n FROM others) >= $4 THEN 'too_many_files'
                         ELSE 'too_large' END AS outcome`,
            [sessionId, path, content, limits.maxFiles, limits.maxTotalBytes]);
        return (rows[0]?.outcome ?? "too_large") as "ok" | "too_many_files" | "too_large";
    }

    async deleteFile(sessionId: string, path: string): Promise<boolean> {
        const r = await this.db.query(`DELETE FROM native_session_files WHERE session_id = $1 AND path = $2`, [sessionId, path]);
        return r.rowCount > 0;
    }

    // ── shared provider objects (e.g. the one Claude environment) ──
    async getState(key: string): Promise<string | null> {
        const { rows } = await this.db.query<{ value: string }>(`SELECT value FROM native_provider_state WHERE key = $1`, [key]);
        return rows[0]?.value ?? null;
    }

    async setState(key: string, value: string): Promise<void> {
        await this.db.query(
            `INSERT INTO native_provider_state (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [key, value]);
    }
}
