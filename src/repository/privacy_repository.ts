import { IDatabaseAdapter } from "../database/idatabaseadapter";

export type PrivacySettingsRow = {
    user_id: string;
    mode: string;
    local_provider: string | null;
    off_detectors: string[];
    custom_terms: { label: string; pattern: string; regex?: boolean }[];
};

// Privacy router settings (per user) and each chat's placeholder vault.
export class PrivacyRepository {
    constructor(private db: IDatabaseAdapter) {}

    async settings(userId: string): Promise<PrivacySettingsRow | null> {
        const r = await this.db.query<PrivacySettingsRow>(`SELECT user_id, mode, local_provider, off_detectors, custom_terms FROM privacy_settings WHERE user_id = $1`, [userId]);
        return r.rows[0] ?? null;
    }

    async saveSettings(s: PrivacySettingsRow): Promise<void> {
        await this.db.query(
            `INSERT INTO privacy_settings (user_id, mode, local_provider, off_detectors, custom_terms, updated_at)
             VALUES ($1, $2, $3, $4, $5, NOW())
             ON CONFLICT (user_id) DO UPDATE SET mode = $2, local_provider = $3, off_detectors = $4, custom_terms = $5, updated_at = NOW()`,
            [s.user_id, s.mode, s.local_provider, JSON.stringify(s.off_detectors), JSON.stringify(s.custom_terms)],
        );
    }

    // The encrypted vault of a chat the user owns (null: none yet).
    async vault(sessionId: string, userId: string): Promise<string | null> {
        const r = await this.db.query<{ privacy_vault: string | null }>(`SELECT privacy_vault FROM sessions WHERE id = $1 AND userid = $2`, [sessionId, userId]);
        return r.rows[0]?.privacy_vault ?? null;
    }

    async saveVault(sessionId: string, userId: string, encrypted: string): Promise<void> {
        await this.db.query(`UPDATE sessions SET privacy_vault = $3 WHERE id = $1 AND userid = $2`, [sessionId, userId, encrypted]);
    }
}
