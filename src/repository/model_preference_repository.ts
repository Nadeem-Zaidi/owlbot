import { IDatabaseAdapter } from "../database/idatabaseadapter";

// Where a user's models come from by default:
//   "platform" — the app's models, counted toward the plan
//   "credits"  — marketplace models, paid from credits
//   "byok"     — the user's own API keys, billed by their provider
export type ModelSource = "platform" | "credits" | "byok";
// "preferred": own keys are the default, app models can still be picked.
// "only": app models are never used for this user.
export type ByokMode = "preferred" | "only";

export type ModelPreference = {
    source: ModelSource | null;   // null = not chosen yet
    byokMode: ByokMode;
    defaultKeyId: string | null;  // null = the first enabled key
    setAt: Date | null;
};

export const MODEL_SOURCES: ModelSource[] = ["platform", "credits", "byok"];
export const BYOK_MODES: ByokMode[] = ["preferred", "only"];

export const NO_PREFERENCE: ModelPreference = { source: null, byokMode: "preferred", defaultKeyId: null, setAt: null };

// The user chose to use only their own keys: app models are hidden and refused.
export const isOnlyOwn = (p: ModelPreference | null | undefined) => p?.source === "byok" && p.byokMode === "only";

export interface ModelPreferenceStore {
    get(userId: string): Promise<ModelPreference>;
    set(userId: string, p: Omit<ModelPreference, "setAt">): Promise<ModelPreference>;
}

// Stored on user_settings (one row per user, shared with the provider-agents switch).
export class ModelPreferenceRepository implements ModelPreferenceStore {
    constructor(private db: IDatabaseAdapter) {}

    async get(userId: string): Promise<ModelPreference> {
        const { rows } = await this.db.query<{ model_source: ModelSource | null; byok_mode: ByokMode | null; default_key_id: string | null; model_source_set_at: Date | null }>(
            `SELECT model_source, byok_mode, default_key_id, model_source_set_at FROM user_settings WHERE user_id = $1`, [userId]);
        const r = rows[0];
        if (!r) return { ...NO_PREFERENCE };
        return { source: r.model_source, byokMode: r.byok_mode ?? "preferred", defaultKeyId: r.default_key_id, setAt: r.model_source_set_at };
    }

    async set(userId: string, p: Omit<ModelPreference, "setAt">): Promise<ModelPreference> {
        const { rows } = await this.db.query<{ model_source_set_at: Date }>(
            `INSERT INTO user_settings (user_id, model_source, byok_mode, default_key_id, model_source_set_at, updated_at)
             VALUES ($1, $2, $3, $4, now(), now())
             ON CONFLICT (user_id) DO UPDATE SET model_source = EXCLUDED.model_source, byok_mode = EXCLUDED.byok_mode,
                 default_key_id = EXCLUDED.default_key_id, model_source_set_at = now(), updated_at = now()
             RETURNING model_source_set_at`,
            [userId, p.source, p.byokMode, p.defaultKeyId]);
        return { ...p, setAt: rows[0]?.model_source_set_at ?? new Date() };
    }
}
