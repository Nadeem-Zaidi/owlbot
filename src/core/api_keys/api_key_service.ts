import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ApiKeyRow } from "../../repository/api_key_repository";

// Developer API keys for the Gluon SDK and gluon-code (Developer API page).
// A key acts as its owner: models, agents and billing are the same as in the app.

export const KEY_PREFIX = "sk-gluon-v1-";
const MAX_KEYS = Number(process.env.API_KEYS_PER_USER ?? 20);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export class ApiKeyError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
    }
}

type Repo = {
    create(k: { id: string; userId: string; name: string; hash: string; prefix: string; last4: string }): Promise<ApiKeyRow>;
    list(userId: string): Promise<ApiKeyRow[]>;
    count(userId: string): Promise<number>;
    byHash(hash: string): Promise<ApiKeyRow | null>;
    update(userId: string, id: string, patch: { name?: string; disabled?: boolean }): Promise<ApiKeyRow | null>;
    delete(userId: string, id: string): Promise<boolean>;
    touch(id: string): Promise<void>;
};

// What the Developer page sees (never the key or its hash).
const keyDto = (k: ApiKeyRow) => ({
    id: k.id,
    name: k.name,
    hint: `${k.key_prefix}…${k.key_last4}`,
    disabled: k.disabled,
    createdAt: k.created_at,
    lastUsedAt: k.last_used_at,
});

const keyName = (v: unknown) => String(v ?? "").trim().slice(0, 60) || "API key";

export class ApiKeyService {
    constructor(private repo: Repo) {}

    async list(userId: string) {
        return (await this.repo.list(userId)).map(keyDto);
    }

    async create(userId: string, body: any) {
        if ((await this.repo.count(userId)) >= MAX_KEYS) throw new ApiKeyError(`You can have up to ${MAX_KEYS} API keys`);
        const secret = KEY_PREFIX + randomBytes(24).toString("hex");
        const row = await this.repo.create({ id: randomUUID(), userId, name: keyName(body?.name), hash: sha256(secret), prefix: secret.slice(0, KEY_PREFIX.length + 4), last4: secret.slice(-4) });
        // The only time the full key is ever returned.
        return { ...keyDto(row), key: secret };
    }

    async update(userId: string, id: string, body: any) {
        const patch: { name?: string; disabled?: boolean } = {};
        if (typeof body?.name === "string") patch.name = keyName(body.name);
        if (typeof body?.disabled === "boolean") patch.disabled = body.disabled;
        const row = await this.repo.update(userId, id, patch);
        if (!row) throw new ApiKeyError("Key not found", 404);
        return keyDto(row);
    }

    async delete(userId: string, id: string) {
        if (!(await this.repo.delete(userId, id))) throw new ApiKeyError("Key not found", 404);
    }

    // The key for an Authorization header value, or null.
    async authenticate(token: string): Promise<ApiKeyRow | null> {
        // Any "sk-<name>-v1-" key: keys made before the app was renamed keep
        // working. The hash lookup is what decides.
        if (!/^sk-[a-z]+-v1-/.test(token) || token.length > 100) return null;
        return this.repo.byHash(sha256(token));
    }

    async touch(id: string): Promise<void> {
        await this.repo.touch(id);
    }
}
