import { IDatabaseAdapter } from "../database/idatabaseadapter";

export type RouteLogEntry = {
    userId: string;
    sessionId: string | null;
    task: string;
    difficulty: number;
    tier: string;
    provider: string | null;
    model: string | null;
    decidedBy: string;
};

export type RouteStat = { task: string; tier: string; total: number; escalated: number };

// Auto mode's decisions (no message text) and whether the user asked the
// strongest model again afterwards — the signal Auto mode learns from.
export class AutoRouteRepository {
    constructor(private db: IDatabaseAdapter) {}

    async log(e: RouteLogEntry): Promise<void> {
        await this.db.query(
            `INSERT INTO auto_route_log (user_id, session_id, task, difficulty, tier, provider, model, decided_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [e.userId, e.sessionId, e.task, e.difficulty, e.tier, e.provider, e.model, e.decidedBy]);
    }

    // The chat's latest automatic decision (last 30 minutes) was not good enough.
    async markEscalated(userId: string, sessionId: string): Promise<boolean> {
        const { rowCount } = await this.db.query(
            `UPDATE auto_route_log SET escalated = true
             WHERE id = (SELECT id FROM auto_route_log
                         WHERE user_id = $1 AND session_id = $2 AND decided_by <> 'forced' AND created_at >= now() - interval '30 minutes'
                         ORDER BY created_at DESC LIMIT 1)
               AND NOT escalated`, [userId, sessionId]);
        return (rowCount ?? 0) > 0;
    }

    async stats(days = 14): Promise<RouteStat[]> {
        const { rows } = await this.db.query<RouteStat>(
            `SELECT task, tier, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE escalated)::int AS escalated
             FROM auto_route_log WHERE decided_by <> 'forced' AND created_at >= now() - ($1 || ' days')::interval
             GROUP BY task, tier ORDER BY task, tier`, [String(days)]);
        return rows;
    }
}
