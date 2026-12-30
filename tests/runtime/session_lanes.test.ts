// Session lanes across servers: turns for one chat run in arrival order even
// when they land on different servers (the shared Redis queue), dead places
// don't block a chat, a turn that gives up leaves the queue, and without Redis
// (or with Redis failing) the in-process lane still keeps order.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionLanes } from "../../src/core/runtime/session_lanes";

// In-memory stand-in for the four lane scripts (join / try / renew / leave),
// with key expiry. Mirrors the Lua in session_lanes.ts.
class FakeRedis {
    private kv = new Map<string, { v: string; exp: number }>();
    private zsets = new Map<string, Map<string, number>>();
    fail = false;

    private alive(k: string): boolean {
        const e = this.kv.get(k);
        if (!e) return false;
        if (e.exp && e.exp <= Date.now()) { this.kv.delete(k); return false; }
        return true;
    }
    private setPx(k: string, v: string, px: number) { this.kv.set(k, { v, exp: Date.now() + px }); }
    private z(k: string) { let s = this.zsets.get(k); if (!s) this.zsets.set(k, (s = new Map())); return s; }
    private sorted(k: string) { return [...this.z(k).entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m); }
    size(k: string) { return this.z(k).size; }

    async eval(script: string, _n: number, seq: string, queue: string, token: string, alive: string, ttl?: string): Promise<number> {
        if (this.fail) throw new Error("connection refused");
        const q = this.z(queue);
        if (script.includes('"incr"')) {                       // join
            const t = Number(this.kv.get(seq)?.v ?? 0) + 1;
            this.kv.set(seq, { v: String(t), exp: 0 });
            q.set(token, t);
            this.setPx(alive + token, "1", Number(ttl));
            return t;
        }
        if (script.includes('"zrank"')) {                      // try
            if (!q.has(token)) return -1;
            this.setPx(alive + token, "1", Number(ttl));
            for (;;) {
                const head = this.sorted(queue)[0];
                if (head === token) return 0;
                if (this.alive(alive + head)) break;
                q.delete(head);
            }
            return this.sorted(queue).indexOf(token);
        }
        if (script.includes('"zscore"')) {                     // renew
            if (!q.has(token)) return 0;
            this.setPx(alive + token, "1", Number(ttl));
            return 1;
        }
        q.delete(token);                                       // leave
        this.kv.delete(alive + token);
        return 1;
    }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function servers(r: FakeRedis | null, n: number, ttl = 400) {
    return Array.from({ length: n }, () => new SessionLanes({ redis: () => r as never, lockTtlMs: ttl, pollMaxMs: 20 }));
}

async function turn(lanes: SessionLanes, chat: string, name: string, ms: number, order: string[], signal?: AbortSignal) {
    const release = await lanes.acquire(chat, signal);
    order.push(name);
    await sleep(ms);
    release();
}

describe("session lanes", () => {
    it("runs turns in arrival order across servers (A on 1, B on 2, C on 1)", async () => {
        const r = new FakeRedis();
        const [s1, s2] = servers(r, 2);
        const order: string[] = [];
        const a = turn(s1, "chat", "A", 250, order); await sleep(20);
        const b = turn(s2, "chat", "B", 30, order); await sleep(20);
        const c = turn(s1, "chat", "C", 30, order);
        await Promise.all([a, b, c]);
        assert.deepEqual(order, ["A", "B", "C"]);
        assert.equal(r.size("gluon:lane:{chat}:q"), 0);
    });

    it("keeps order for many turns spread over three servers", async () => {
        const r = new FakeRedis();
        const ss = servers(r, 3);
        const order: string[] = [];
        const want: string[] = [];
        const runs: Promise<void>[] = [];
        for (let i = 0; i < 10; i++) {
            want.push(`m${i}`);
            runs.push(turn(ss[(i * 7) % 3], "chat", `m${i}`, 10 + (i % 3) * 10, order));
            await sleep(3);
        }
        await Promise.all(runs);
        assert.deepEqual(order, want);
    });

    it("keeps everyone's place while a turn runs longer than the heartbeat ttl", async () => {
        const r = new FakeRedis();
        const [s1, s2] = servers(r, 2, 150);
        const order: string[] = [];
        const a = turn(s1, "chat", "A", 600, order); await sleep(10);
        const b = turn(s2, "chat", "B", 200, order); await sleep(10);
        const c = turn(s1, "chat", "C", 10, order);
        await Promise.all([a, b, c]);
        assert.deepEqual(order, ["A", "B", "C"]);
    });

    it("skips a place whose server died (heartbeat expired)", async () => {
        const r = new FakeRedis();
        // A crashed server's place: joined, then never polled, renewed or left.
        await r.eval('"incr"', 2, "gluon:lane:{chat}:seq", "gluon:lane:{chat}:q", "dead", "gluon:lane:{chat}:alive:", "150");
        const [s1] = servers(r, 1, 150);
        const order: string[] = [];
        const t0 = Date.now();
        await turn(s1, "chat", "next", 5, order);
        assert.deepEqual(order, ["next"]);
        assert.ok(Date.now() - t0 >= 140, "waited for the dead place's heartbeat to lapse");
    });

    it("a turn that gives up while waiting leaves the queue", async () => {
        const r = new FakeRedis();
        const [s1, s2, s3] = servers(r, 3);
        const order: string[] = [];
        const ac = new AbortController();
        const a = turn(s1, "chat", "A", 150, order); await sleep(10);
        const b = turn(s2, "chat", "B", 10, order, ac.signal).catch((e: Error) => order.push(`B:${e.name}`)); await sleep(10);
        const c = turn(s3, "chat", "C", 10, order); await sleep(30);
        ac.abort();
        await Promise.all([a, b, c]);
        // A was running when B gave up; C, behind B, still got its turn.
        assert.deepEqual(order, ["A", "B:AbortError", "C"]);
        assert.equal(r.size("gluon:lane:{chat}:q"), 0);
    });

    it("without Redis, one process still runs a chat's turns one at a time, in order", async () => {
        const [s1] = servers(null, 1);
        const order: string[] = [];
        await Promise.all([turn(s1, "chat", "A", 40, order), turn(s1, "chat", "B", 5, order), turn(s1, "chat", "C", 5, order)]);
        assert.deepEqual(order, ["A", "B", "C"]);
    });

    it("falls back to the in-process lane when Redis fails", async () => {
        const r = new FakeRedis();
        r.fail = true;
        const [s1] = servers(r, 1);
        const order: string[] = [];
        const warn = console.warn;
        console.warn = () => {};
        try {
            await Promise.all([turn(s1, "chat", "A", 30, order), turn(s1, "chat", "B", 5, order)]);
        } finally {
            console.warn = warn;
        }
        assert.deepEqual(order, ["A", "B"]);
    });
});
