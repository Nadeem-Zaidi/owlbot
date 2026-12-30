// Developer API keys (sk-gluon-…) for the SDK, after the marketplace was removed.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ApiKeyService, KEY_PREFIX } from "../../src/core/api_keys/api_key_service";
import type { ApiKeyRow } from "../../src/repository/api_key_repository";

function service() {
    const rows: ApiKeyRow[] = [];
    const svc = new ApiKeyService({
        create: async (k) => { const r = { id: k.id, user_id: k.userId, name: k.name, key_hash: k.hash, key_prefix: k.prefix, key_last4: k.last4, disabled: false, created_at: new Date(), last_used_at: null }; rows.push(r); return r; },
        list: async (u) => rows.filter((r) => r.user_id === u),
        count: async (u) => rows.filter((r) => r.user_id === u).length,
        byHash: async (h) => rows.find((r) => r.key_hash === h) ?? null,
        update: async (u, id, p) => { const r = rows.find((x) => x.user_id === u && x.id === id); if (!r) return null; Object.assign(r, p); return r; },
        delete: async (u, id) => { const i = rows.findIndex((x) => x.user_id === u && x.id === id); if (i < 0) return false; rows.splice(i, 1); return true; },
        touch: async (id) => { const r = rows.find((x) => x.id === id); if (r) r.last_used_at = new Date(); },
    });
    return { svc, rows };
}

describe("developer API keys", () => {
    it("shows a new key once, stores only its hash, and signs the SDK in with it", async () => {
        const { svc, rows } = service();
        const created = await svc.create("u1", { name: "laptop" });
        assert.ok(created.key.startsWith(KEY_PREFIX));
        assert.equal(created.hint, `${created.key.slice(0, KEY_PREFIX.length + 4)}…${created.key.slice(-4)}`);
        assert.ok(!JSON.stringify(rows).includes(created.key), "the key itself is never stored");
        assert.ok(!("key" in (await svc.list("u1"))[0]), "listing never returns the key");

        assert.equal((await svc.authenticate(created.key))?.user_id, "u1");
        assert.equal(await svc.authenticate(`${KEY_PREFIX}wrong`), null);
        assert.equal(await svc.authenticate("Bearer something-else"), null);

        assert.equal((await svc.update("u1", created.id, { disabled: true })).disabled, true);
        await assert.rejects(svc.update("u2", created.id, { name: "mine now" }), /not found/);
        await svc.delete("u1", created.id);
        assert.equal(await svc.authenticate(created.key), null);
    });
});
