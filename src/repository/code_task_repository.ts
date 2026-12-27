import { randomUUID } from "node:crypto";
import { IDatabaseAdapter } from "../database/idatabaseadapter";

export type CodeRepoRow = { id: string; user_id: string; name: string; repo: string; token_enc: string; default_branch: string; created_at: Date };
export type CodeTaskStatus = "queued" | "running" | "pr_open" | "no_changes" | "merged" | "closed" | "failed" | "cancelled";
export type CodeTaskRow = {
    id: string; user_id: string; repo_id: string; number: number; prompt: string; status: CodeTaskStatus;
    branch: string | null; pr_number: number | null; pr_url: string | null; summary: string | null; diff_stat: string | null; error: string | null;
    created_at: Date; updated_at: Date;
};
export type CodeTaskWithRepo = CodeTaskRow & { repo: string; repo_name: string };

// Coding tasks from chat: the GitHub repos a user connected, and the tasks.
export class CodeTaskRepository {
    constructor(private db: IDatabaseAdapter) {}

    async repos(userId: string): Promise<CodeRepoRow[]> {
        return (await this.db.query<CodeRepoRow>(`SELECT * FROM code_repos WHERE user_id = $1 ORDER BY created_at`, [userId])).rows;
    }

    async repo(id: string, userId: string): Promise<CodeRepoRow | null> {
        return (await this.db.query<CodeRepoRow>(`SELECT * FROM code_repos WHERE id = $1 AND user_id = $2`, [id, userId])).rows[0] ?? null;
    }

    async addRepo(r: Omit<CodeRepoRow, "id" | "created_at">): Promise<CodeRepoRow> {
        return (await this.db.query<CodeRepoRow>(
            `INSERT INTO code_repos (id, user_id, name, repo, token_enc, default_branch) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
            [randomUUID(), r.user_id, r.name, r.repo, r.token_enc, r.default_branch],
        )).rows[0];
    }

    async deleteRepo(id: string, userId: string): Promise<boolean> {
        return ((await this.db.query(`DELETE FROM code_repos WHERE id = $1 AND user_id = $2`, [id, userId])).rowCount ?? 0) > 0;
    }

    // Numbers count up per user (#1, #2, …) so a chat can say "/merge 3".
    async addTask(t: { user_id: string; repo_id: string; prompt: string }): Promise<CodeTaskRow> {
        return (await this.db.query<CodeTaskRow>(
            `INSERT INTO code_tasks (id, user_id, repo_id, number, prompt, status)
             VALUES ($1, $2, $3, COALESCE((SELECT MAX(number) FROM code_tasks WHERE user_id = $2), 0) + 1, $4, 'queued') RETURNING *`,
            [randomUUID(), t.user_id, t.repo_id, t.prompt],
        )).rows[0];
    }

    async update(id: string, f: Partial<Pick<CodeTaskRow, "status" | "branch" | "pr_number" | "pr_url" | "summary" | "diff_stat" | "error">>): Promise<void> {
        const keys = Object.keys(f) as (keyof typeof f)[];
        if (!keys.length) return;
        const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
        await this.db.query(`UPDATE code_tasks SET ${sets}, updated_at = NOW() WHERE id = $1`, [id, ...keys.map((k) => f[k] ?? null)]);
    }

    private readonly select = `SELECT t.*, r.repo, r.name AS repo_name FROM code_tasks t JOIN code_repos r ON r.id = t.repo_id`;

    async tasks(userId: string, limit = 20): Promise<CodeTaskWithRepo[]> {
        return (await this.db.query<CodeTaskWithRepo>(`${this.select} WHERE t.user_id = $1 ORDER BY t.number DESC LIMIT $2`, [userId, limit])).rows;
    }

    async task(userId: string, number: number): Promise<CodeTaskWithRepo | null> {
        return (await this.db.query<CodeTaskWithRepo>(`${this.select} WHERE t.user_id = $1 AND t.number = $2`, [userId, number])).rows[0] ?? null;
    }

    async latest(userId: string): Promise<CodeTaskWithRepo | null> {
        return (await this.db.query<CodeTaskWithRepo>(`${this.select} WHERE t.user_id = $1 ORDER BY t.number DESC LIMIT 1`, [userId])).rows[0] ?? null;
    }

    // Tasks left "running" by a restart can't continue.
    async failInterrupted(): Promise<number> {
        return (await this.db.query(`UPDATE code_tasks SET status = 'failed', error = 'The server restarted while this task ran.', updated_at = NOW() WHERE status IN ('queued', 'running')`)).rowCount ?? 0;
    }
}
