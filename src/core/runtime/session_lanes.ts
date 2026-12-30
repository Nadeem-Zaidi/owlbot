import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { redis } from "../../infra/redis";

// One turn at a time per session, any number of sessions in parallel.
//
// Two messages for the same chat (two browser tabs, a fast double-send, the
// web app and WhatsApp on one chat) used to start two model runs at once:
// both read the same history, both answered, and their saved messages
// interleaved. Each session now has a FIFO lane; a turn waits for the one
// before it.
//
// In one process the lane is a promise chain. With REDIS_URL set, every turn
// also takes a numbered place in a shared Redis queue the moment it arrives,
// and runs only when it reaches the head. That keeps arrival order across
// cluster workers and servers: A on server 1, B on server 2, then C on
// server 1 run A, B, C. (A plain lock couldn't: when A let go, C, already
// waiting on the same server, grabbed it before B's next retry.)
//
// Each place has a heartbeat key, refreshed while waiting and while running.
// A place whose heartbeat expired (crashed server, abandoned request) is
// dropped when it reaches the head, so it can't block the chat.

export class LaneFullError extends Error {
    constructor(public readonly waiting: number) {
        super("Too many messages are waiting in this chat. Wait for the current reply to finish.");
    }
}

export class LaneTimeoutError extends Error {
    constructor() {
        super("This chat is still busy with an earlier message. Try again in a moment.");
    }
}

export type LaneRelease = () => void;

type LaneOptions = {
    // Max turns waiting behind the running one, per session.
    cap?: number;
    // Give up waiting after this long.
    maxWaitMs?: number;
    // Heartbeat lifetime of a queue place; refreshed while waiting and every
    // third of it while running, so a crashed process frees the chat within
    // this time.
    lockTtlMs?: number;
    // How often a waiting turn checks the shared queue (ms): the slowest.
    pollMaxMs?: number;
    redis?: () => Redis | null;
};

// Keys share a {hash tag} so the scripts stay in one slot on Redis Cluster.
const laneKeys = (sessionId: string) => {
    const base = `gluon:lane:{${sessionId}}`;
    return { seq: `${base}:seq`, queue: `${base}:q`, alive: `${base}:alive:` };
};

// KEYS: seq, queue. ARGV: token, alive prefix, heartbeat ttl ms, idle ms.
// Take the next number and join the queue with it.
const JOIN_SCRIPT = `
local t = redis.call("incr", KEYS[1])
redis.call("zadd", KEYS[2], t, ARGV[1])
redis.call("set", ARGV[2] .. ARGV[1], "1", "PX", ARGV[3])
redis.call("pexpire", KEYS[1], ARGV[4])
redis.call("pexpire", KEYS[2], ARGV[4])
return t`;

// Refresh our heartbeat, drop dead places at the head, and return how many
// places are ahead of ours (0: our turn). -1: our place is gone.
const TRY_SCRIPT = `
if not redis.call("zscore", KEYS[2], ARGV[1]) then return -1 end
redis.call("set", ARGV[2] .. ARGV[1], "1", "PX", ARGV[3])
redis.call("pexpire", KEYS[1], ARGV[4])
redis.call("pexpire", KEYS[2], ARGV[4])
while true do
  local head = redis.call("zrange", KEYS[2], 0, 0)[1]
  if head == ARGV[1] then return 0 end
  if redis.call("exists", ARGV[2] .. head) == 1 then break end
  redis.call("zrem", KEYS[2], head)
end
return redis.call("zrank", KEYS[2], ARGV[1])`;

// While running: keep our place (and the queue) alive. 0: we lost it.
const RENEW_SCRIPT = `
if not redis.call("zscore", KEYS[2], ARGV[1]) then return 0 end
redis.call("set", ARGV[2] .. ARGV[1], "1", "PX", ARGV[3])
redis.call("pexpire", KEYS[1], ARGV[4])
redis.call("pexpire", KEYS[2], ARGV[4])
return 1`;

// Give our place up.
const LEAVE_SCRIPT = `
redis.call("zrem", KEYS[2], ARGV[1])
redis.call("del", ARGV[2] .. ARGV[1])
return 1`;

type Place = { r: Redis; keys: ReturnType<typeof laneKeys>; token: string };

export class SessionLanes {
    private tails = new Map<string, Promise<void>>();
    private depth = new Map<string, number>();
    private readonly cap: number;
    private readonly maxWaitMs: number;
    private readonly lockTtlMs: number;
    private readonly pollMaxMs: number;
    private readonly getRedis: () => Redis | null;
    private redisWarned = false;

    constructor(opts: LaneOptions = {}) {
        this.cap = opts.cap ?? 20;
        this.maxWaitMs = opts.maxWaitMs ?? 10 * 60_000;
        this.lockTtlMs = opts.lockTtlMs ?? 30_000;
        this.pollMaxMs = opts.pollMaxMs ?? 250;
        this.getRedis = opts.redis ?? redis;
    }

    // Turns queued or running for a session (0 when idle).
    waiting(sessionId: string): number {
        return this.depth.get(sessionId) ?? 0;
    }

    // Sessions with a turn queued or running in this process.
    activeSessions(): number {
        return this.depth.size;
    }

    // Resolves when it's this turn's go; call the returned release() when the
    // turn ends. Rejects with LaneFullError / LaneTimeoutError, or an
    // AbortError when `signal` fires while waiting.
    async acquire(sessionId: string, signal?: AbortSignal, onQueued?: (ahead: number) => void): Promise<LaneRelease> {
        const ahead = this.depth.get(sessionId) ?? 0;
        if (ahead > this.cap) throw new LaneFullError(ahead);
        this.depth.set(sessionId, ahead + 1);

        let releaseLocal!: () => void;
        const mine = new Promise<void>((resolve) => { releaseLocal = resolve; });
        const previous = this.tails.get(sessionId) ?? Promise.resolve();
        const tail = previous.then(() => mine);
        this.tails.set(sessionId, tail);

        const finish = () => {
            releaseLocal();
            const left = (this.depth.get(sessionId) ?? 1) - 1;
            if (left <= 0) this.depth.delete(sessionId); else this.depth.set(sessionId, left);
            if (this.tails.get(sessionId) === tail) this.tails.delete(sessionId);
        };

        // Take a place in the shared queue now, before any waiting, so the
        // order is the order turns arrived in, whichever server got them.
        // (No await before this: same-process turns join in call order.)
        const place = this.join(sessionId);
        const deadline = Date.now() + this.maxWaitMs;

        try {
            if (ahead > 0) onQueued?.(ahead);
            const joined = await place;
            // With Redis the shared queue orders this process's turns too (and
            // its polling keeps our heartbeat fresh), so we don't also wait on
            // the local chain. Without Redis, the local chain is the lane.
            if (!joined) await waitFor(previous, signal, Math.max(0, deadline - Date.now()));
            const unlockRedis = await this.waitTurn(joined, signal, deadline, ahead > 0 ? undefined : onQueued);
            let released = false;
            return () => {
                if (released) return;
                released = true;
                unlockRedis();
                finish();
            };
        } catch (err) {
            void place.then((p) => p && this.leave(p));
            finish();
            throw err;
        }
    }

    // Cross-process part. No Redis (or Redis down) → in-process only.
    private join(sessionId: string): Promise<Place | null> {
        const r = this.getRedis();
        if (!r) return Promise.resolve(null);
        const keys = laneKeys(sessionId);
        const token = randomUUID();
        return this.joinWith({ r, keys, token });
    }

    private joinWith(place: Place): Promise<Place | null> {
        const { r, keys, token } = place;
        return r.eval(JOIN_SCRIPT, 2, keys.seq, keys.queue, token, keys.alive, String(this.lockTtlMs), String(this.idleMs()))
            .then(() => place, (err) => { this.warnRedis(err); return null; });
    }

    // Waits until our place reaches the head of the shared queue.
    private async waitTurn(place: Place | null, signal: AbortSignal | undefined, deadline: number, onQueued?: (ahead: number) => void): Promise<() => void> {
        if (!place) return () => {};
        const { r, keys, token } = place;
        const args = [keys.alive, String(this.lockTtlMs), String(this.idleMs())];
        let delay = 25;
        let reported = false;
        try {
            for (;;) {
                const ahead = Number(await r.eval(TRY_SCRIPT, 2, keys.seq, keys.queue, token, ...args));
                if (ahead === 0) break;
                if (ahead < 0) {
                    // Our heartbeat lapsed (this process stalled for longer than
                    // the ttl) and the place was dropped: queue again at the back.
                    console.warn(`[runtime] chat lane place expired while waiting; queuing again`);
                    if (!(await this.joinWith(place))) return () => {};
                    continue;
                }
                if (!reported) { reported = true; onQueued?.(ahead); }
                if (signal?.aborted) throw abortError();
                if (Date.now() > deadline) throw new LaneTimeoutError();
                // The order is fixed by the queue; polling only sets how soon
                // we notice our turn.
                await sleep(delay, signal);
                delay = Math.min(this.pollMaxMs, delay * 2);
            }
        } catch (err) {
            void this.leave(place);
            if (err instanceof LaneTimeoutError || isAbort(err)) throw err;
            this.warnRedis(err);
            return () => {};
        }
        let lostWarned = false;
        const renew = setInterval(() => {
            r.eval(RENEW_SCRIPT, 2, keys.seq, keys.queue, token, ...args).then((ok) => {
                if (Number(ok) === 0 && !lostWarned) {
                    lostWarned = true;
                    console.warn(`[runtime] chat lane place lost while running (heartbeat lapsed); the next turn may overlap this one`);
                }
            }, () => {});
        }, Math.max(100, Math.floor(this.lockTtlMs / 3)));
        renew.unref?.();
        return () => {
            clearInterval(renew);
            void this.leave(place);
        };
    }

    private leave({ r, keys, token }: Place): Promise<void> {
        return r.eval(LEAVE_SCRIPT, 2, keys.seq, keys.queue, token, keys.alive).then(() => {}, () => {});
    }

    // Queue keys outlive any wait or heartbeat, then vanish once a chat is idle.
    private idleMs(): number {
        return this.maxWaitMs + this.lockTtlMs * 4;
    }

    private warnRedis(err: unknown): void {
        if (this.redisWarned) return;
        this.redisWarned = true;
        console.warn(`[runtime] Redis lane queue unavailable (${err instanceof Error ? err.message : err}); chats are serialized per process only`);
    }
}

function abortError(): Error {
    const e = new Error("aborted");
    e.name = "AbortError";
    return e;
}

export function isAbort(err: unknown): boolean {
    return err instanceof Error && err.name === "AbortError";
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(t); reject(abortError()); };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

// Waits for `p`, unless the signal fires or the wait gets too long.
function waitFor(p: Promise<void>, signal: AbortSignal | undefined, maxMs: number): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => { cleanup(); reject(new LaneTimeoutError()); }, maxMs);
        const onAbort = () => { cleanup(); reject(abortError()); };
        const cleanup = () => { clearTimeout(t); signal?.removeEventListener("abort", onAbort); };
        signal?.addEventListener("abort", onAbort, { once: true });
        p.then(() => { cleanup(); resolve(); }, () => { cleanup(); resolve(); });
    });
}
