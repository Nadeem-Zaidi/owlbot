import { randomUUID } from "node:crypto";
import { redis, redisSubscriber } from "./redis";

// A question the server sends to a client mid-turn (through the chat stream)
// and waits on until the client answers with a separate request: a command
// for the desktop app to run, a tool for the SDK to run on the caller's
// machine.
//
// Waiting requests live in this process. With several processes/servers the
// answer may arrive at another one: requests are also kept in Redis and the
// answer is relayed over a channel.
type Pending<T> = { userId: string; resolve: (r: T) => void };

export class PendingAnswers<T> {
    private pending = new Map<string, Pending<T>>();
    private subscribed = false;
    private channel: string;
    private prefix: string;

    // `name`: what Redis keys and the relay channel are called after.
    constructor(name: string, private ends: { expired: T; cancelled: T }) {
        this.channel = `owlbot:${name}-results`;
        this.prefix = `owlbot:${name}:`;
    }

    // A new request id and the answer to wait for. Never rejects: no answer
    // within waitMs settles as `expired`, an abort as `cancelled`.
    open(userId: string, waitMs: number, signal?: AbortSignal): { id: string; answer: Promise<T> } {
        const id = randomUUID();
        const answer = new Promise<T>((resolve) => {
            let settled = false;
            const finish = (r: T) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                this.pending.delete(id);
                void redis()?.del(this.prefix + id).catch(() => {});
                resolve(r);
            };
            const onAbort = () => finish(this.ends.cancelled);
            const timer = setTimeout(() => finish(this.ends.expired), waitMs);
            if (signal?.aborted) return finish(this.ends.cancelled);
            signal?.addEventListener("abort", onAbort, { once: true });
            this.pending.set(id, { userId, resolve: finish });
            const r = redis();
            if (r) {
                this.ensureSubscribed();
                void r.set(this.prefix + id, JSON.stringify({ userId }), "PX", waitMs)
                    .catch((e) => console.error(`[${this.channel}] couldn't store request:`, e?.message));
            }
        });
        return { id, answer };
    }

    // The client's answer. false: no such request for this user (expired,
    // already answered, or someone else's).
    async settle(userId: string, id: string, result: T): Promise<boolean> {
        const local = this.pending.get(id);
        if (local) {
            if (local.userId !== userId) return false;
            local.resolve(result);
            return true;
        }
        const r = redis();
        const stored = r ? await r.get(this.prefix + id).catch(() => null) : null;
        if (!stored || (JSON.parse(stored) as { userId: string }).userId !== userId) return false;
        await r!.publish(this.channel, JSON.stringify({ id, result }));
        return true;
    }

    // Requests waiting in this process (tests, shutdown).
    get size(): number {
        return this.pending.size;
    }

    private ensureSubscribed() {
        const sub = redisSubscriber();
        if (!sub || this.subscribed) return;
        this.subscribed = true;
        void sub.subscribe(this.channel).catch((e) => console.error(`[${this.channel}] subscribe failed:`, e?.message));
        sub.on("message", (channel, raw) => {
            if (channel !== this.channel) return;
            try {
                const { id, result } = JSON.parse(raw) as { id: string; result: T };
                this.pending.get(id)?.resolve(result);
            } catch { /* ignore malformed */ }
        });
    }
}
