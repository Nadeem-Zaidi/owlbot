import { randomUUID } from "node:crypto";
import { IDatabaseAdapter } from "../database/idatabaseadapter";

export type FeedbackRow = { id: string; agent_id: string; user_id: string; session_id: string | null; rating: number; question: string; answer: string; comment: string | null; created_at: Date };
export type TestCaseRow = { id: string; agent_id: string; user_id: string; input: string; expectation: string; feedback_id: string | null; enabled: boolean; created_at: Date };
export type CaseResult = { case_id: string; pass: boolean; reason: string; output: string };
export type Score = { passed: number; total: number; results: CaseResult[] };
export type ImprovementStatus = "running" | "proposed" | "approved" | "rejected" | "no_change" | "no_improvement" | "failed" | "undone";
export type ImprovementRow = {
    id: string; agent_id: string; user_id: string; status: ImprovementStatus;
    old_instructions: string; new_instructions: string | null; rationale: string | null;
    before: Score | null; after: Score | null; error: string | null; created_at: Date; decided_at: Date | null;
};

// Self-improving agents: feedback on answers, the test cases made from it,
// and the instruction changes proposed (and approved or not).
export class ImprovementRepository {
    constructor(private db: IDatabaseAdapter) {}

    async addFeedback(f: Omit<FeedbackRow, "id" | "created_at">): Promise<FeedbackRow> {
        const r = await this.db.query<FeedbackRow>(
            `INSERT INTO agent_feedback (id, agent_id, user_id, session_id, rating, question, answer, comment)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
            [randomUUID(), f.agent_id, f.user_id, f.session_id, f.rating, f.question, f.answer, f.comment],
        );
        return r.rows[0];
    }

    async listFeedback(agentId: string, limit = 50): Promise<FeedbackRow[]> {
        return (await this.db.query<FeedbackRow>(`SELECT * FROM agent_feedback WHERE agent_id = $1 ORDER BY created_at DESC LIMIT $2`, [agentId, limit])).rows;
    }

    async listCases(agentId: string): Promise<TestCaseRow[]> {
        return (await this.db.query<TestCaseRow>(`SELECT * FROM agent_test_cases WHERE agent_id = $1 ORDER BY created_at DESC`, [agentId])).rows;
    }

    async getCase(id: string): Promise<TestCaseRow | null> {
        return (await this.db.query<TestCaseRow>(`SELECT * FROM agent_test_cases WHERE id = $1`, [id])).rows[0] ?? null;
    }

    async addCase(c: { agent_id: string; user_id: string; input: string; expectation: string; feedback_id: string | null }): Promise<TestCaseRow> {
        const r = await this.db.query<TestCaseRow>(
            `INSERT INTO agent_test_cases (id, agent_id, user_id, input, expectation, feedback_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
            [randomUUID(), c.agent_id, c.user_id, c.input, c.expectation, c.feedback_id],
        );
        return r.rows[0];
    }

    async updateCase(id: string, c: { input: string; expectation: string; enabled: boolean }): Promise<TestCaseRow | null> {
        return (await this.db.query<TestCaseRow>(`UPDATE agent_test_cases SET input = $2, expectation = $3, enabled = $4 WHERE id = $1 RETURNING *`, [id, c.input, c.expectation, c.enabled])).rows[0] ?? null;
    }

    async deleteCase(id: string): Promise<void> {
        await this.db.query(`DELETE FROM agent_test_cases WHERE id = $1`, [id]);
    }

    async addImprovement(i: { agent_id: string; user_id: string; old_instructions: string }): Promise<ImprovementRow> {
        const r = await this.db.query<ImprovementRow>(
            `INSERT INTO agent_improvements (id, agent_id, user_id, status, old_instructions) VALUES ($1,$2,$3,'running',$4) RETURNING *`,
            [randomUUID(), i.agent_id, i.user_id, i.old_instructions],
        );
        return r.rows[0];
    }

    async finishImprovement(id: string, f: { status: ImprovementStatus; new_instructions?: string | null; rationale?: string | null; before?: Score | null; after?: Score | null; error?: string | null }): Promise<void> {
        await this.db.query(
            `UPDATE agent_improvements SET status = $2, new_instructions = $3, rationale = $4, before = $5, after = $6, error = $7 WHERE id = $1`,
            [id, f.status, f.new_instructions ?? null, f.rationale ?? null, f.before ? JSON.stringify(f.before) : null, f.after ? JSON.stringify(f.after) : null, f.error ?? null],
        );
    }

    async decide(id: string, status: ImprovementStatus): Promise<void> {
        await this.db.query(`UPDATE agent_improvements SET status = $2, decided_at = NOW() WHERE id = $1`, [id, status]);
    }

    async getImprovement(id: string): Promise<ImprovementRow | null> {
        return (await this.db.query<ImprovementRow>(`SELECT * FROM agent_improvements WHERE id = $1`, [id])).rows[0] ?? null;
    }

    async listImprovements(agentId: string, limit = 20): Promise<ImprovementRow[]> {
        return (await this.db.query<ImprovementRow>(`SELECT * FROM agent_improvements WHERE agent_id = $1 ORDER BY created_at DESC LIMIT $2`, [agentId, limit])).rows;
    }

    async setInstructions(agentId: string, instructions: string): Promise<void> {
        await this.db.query(`UPDATE agents SET instructions = $2, updated_at = NOW() WHERE id = $1`, [agentId, instructions]);
    }

    async setAutoImprove(agentId: string, on: boolean): Promise<void> {
        await this.db.query(`UPDATE agents SET auto_improve = $2 WHERE id = $1`, [agentId, on]);
    }

    async autoImprove(agentId: string): Promise<boolean> {
        return (await this.db.query<{ auto_improve: boolean }>(`SELECT auto_improve FROM agents WHERE id = $1`, [agentId])).rows[0]?.auto_improve === true;
    }

    // Agents with auto-improve on and a thumbs-down since their last attempt.
    async dueForImprovement(limit = 20): Promise<{ agent_id: string; user_id: string }[]> {
        return (await this.db.query<{ agent_id: string; user_id: string }>(
            `SELECT a.id AS agent_id, a.user_id
               FROM agents a
              WHERE a.auto_improve = TRUE
                AND EXISTS (
                    SELECT 1 FROM agent_feedback f
                     WHERE f.agent_id = a.id AND f.rating < 0
                       AND f.created_at > COALESCE((SELECT MAX(i.created_at) FROM agent_improvements i WHERE i.agent_id = a.id), 'epoch'))
                AND NOT EXISTS (SELECT 1 FROM agent_improvements i WHERE i.agent_id = a.id AND i.status IN ('running', 'proposed'))
              LIMIT $1`,
            [limit],
        )).rows;
    }
}
