import { randomUUID } from "node:crypto";
import { IDatabaseAdapter } from "../database/idatabaseadapter";
import type { AppInput } from "../core/apps/app_rules";

export type AppRow = AppInput & { id: string; user_id: string; created_at: Date; updated_at: Date };
export type AppSummaryRow = Omit<AppRow, "html" | "css" | "js">;

// SQL for custom apps. Addresses are unique across all users; everything
// else is scoped to the owner.
export class AppRepository {
    constructor(private db: IDatabaseAdapter) {}

    async list(userId: string): Promise<AppSummaryRow[]> {
        const { rows } = await this.db.query<AppSummaryRow>(
            `SELECT id, user_id, kind, slug, name, description, target_type, target_id, created_at, updated_at
             FROM custom_apps WHERE user_id = $1 ORDER BY updated_at DESC`, [userId]);
        return rows;
    }

    async get(id: string, userId: string): Promise<AppRow | null> {
        const { rows } = await this.db.query<AppRow>(`SELECT * FROM custom_apps WHERE id = $1 AND user_id = $2`, [id, userId]);
        return rows[0] ?? null;
    }

    async bySlug(slug: string, userId: string): Promise<AppRow | null> {
        const { rows } = await this.db.query<AppRow>(`SELECT * FROM custom_apps WHERE slug = $1 AND user_id = $2`, [slug, userId]);
        return rows[0] ?? null;
    }

    // These return null when the address is taken (or, for update, the app isn't this user's).
    async create(userId: string, a: AppInput): Promise<AppRow | null> {
        const { rows } = await this.db.query<AppRow>(
            `INSERT INTO custom_apps (id, user_id, slug, name, description, target_type, target_id, html, css, js, kind)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (slug) DO NOTHING RETURNING *`,
            [randomUUID(), userId, a.slug, a.name, a.description, a.target_type, a.target_id, a.html, a.css, a.js, a.kind]);
        return rows[0] ?? null;
    }

    async update(id: string, userId: string, a: AppInput): Promise<AppRow | null> {
        const { rows } = await this.db.query<AppRow>(
            `UPDATE custom_apps SET slug=$3, name=$4, description=$5, target_type=$6, target_id=$7, html=$8, css=$9, js=$10, updated_at=now()
             WHERE id=$1 AND user_id=$2 AND NOT EXISTS (SELECT 1 FROM custom_apps o WHERE o.slug = $3 AND o.id <> $1) RETURNING *`,
            [id, userId, a.slug, a.name, a.description, a.target_type, a.target_id, a.html, a.css, a.js]);
        return rows[0] ?? null;
    }

    async remove(id: string, userId: string): Promise<boolean> {
        const { rows } = await this.db.query(`DELETE FROM custom_apps WHERE id = $1 AND user_id = $2 RETURNING id`, [id, userId]);
        return rows.length > 0;
    }
}
