import { IDatabaseAdapter } from "../database/idatabaseadapter";

// Developer API keys (sk-owl-…) for the Owl Bot SDK. Only a SHA-256 hash of
// each key is stored; the key itself is shown once, when it is created.
export type ApiKeyRow = {
    id: string;
    user_id: string;
    name: string;
    key_hash: string;
    key_prefix: string;
    key_last4: string;
    disabled: boolean;
    created_at: Date;
    last_used_at: Date | null;
};

const COLS = "id, user_id, name, key_hash, key_prefix, key_last4, disabled, created_at, last_used_at";

export class ApiKeyRepository {
    constructor(private db: IDatabaseAdapter) {}

    async create(k: { id: string; userId: string; name: string; hash: string; prefix: string; last4: string }): Promise<ApiKeyRow> {
        const { rows } = await this.db.query<ApiKeyRow>(
            `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, key_last4) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLS}`,
            [k.id, k.userId, k.name, k.hash, k.prefix, k.last4],
        );
        return rows[0];
    }

    async list(userId: string): Promise<ApiKeyRow[]> {
        const { rows } = await this.db.query<ApiKeyRow>(`SELECT ${COLS} FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC`, [userId]);
        return rows;
    }

    async count(userId: string): Promise<number> {
        const { rows } = await this.db.query<{ n: string }>(`SELECT COUNT(*) AS n FROM api_keys WHERE user_id = $1`, [userId]);
        return Number(rows[0]?.n ?? 0);
    }

    async byHash(hash: string): Promise<ApiKeyRow | null> {
        const { rows } = await this.db.query<ApiKeyRow>(`SELECT ${COLS} FROM api_keys WHERE key_hash = $1`, [hash]);
        return rows[0] ?? null;
    }

    async update(userId: string, id: string, patch: { name?: string; disabled?: boolean }): Promise<ApiKeyRow | null> {
        const { rows } = await this.db.query<ApiKeyRow>(
            `UPDATE api_keys SET name = COALESCE($3, name), disabled = COALESCE($4, disabled)
             WHERE user_id = $1 AND id = $2 RETURNING ${COLS}`,
            [userId, id, patch.name ?? null, patch.disabled ?? null],
        );
        return rows[0] ?? null;
    }

    async delete(userId: string, id: string): Promise<boolean> {
        const { rowCount } = await this.db.query(`DELETE FROM api_keys WHERE user_id = $1 AND id = $2`, [userId, id]);
        return (rowCount ?? 0) > 0;
    }

    async touch(id: string): Promise<void> {
        await this.db.query(`UPDATE api_keys SET last_used_at = now() WHERE id = $1`, [id]);
    }
}
