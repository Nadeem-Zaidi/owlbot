import { findSensitive, type CustomTerm } from "./detect";

// One chat's placeholders: each sensitive value gets a stable stand-in such
// as [EMAIL_1] the first time it's seen, and keeps it for the whole chat, so
// the model can still say "write to [EMAIL_1]" and the user sees the real
// address. Stored encrypted with the session (sessions.privacy_vault).
export type VaultData = { counters: Record<string, number>; values: Record<string, string> };

export const PLACEHOLDER = /\[([A-Z][A-Z0-9_]{0,24})_(\d{1,4})\]/g;

export class Vault {
    private byValue = new Map<string, string>();
    changed = false;

    constructor(private data: VaultData = { counters: {}, values: {} }) {
        for (const [ph, v] of Object.entries(data.values)) this.byValue.set(v, ph);
    }

    get size(): number {
        return Object.keys(this.data.values).length;
    }

    toJSON(): VaultData {
        return this.data;
    }

    private placeholderFor(value: string, tag: string): string {
        const known = this.byValue.get(value);
        if (known) return known;
        const n = (this.data.counters[tag] ?? 0) + 1;
        this.data.counters[tag] = n;
        const ph = `[${tag}_${n}]`;
        this.data.values[ph] = value;
        this.byValue.set(value, ph);
        this.changed = true;
        return ph;
    }

    // Replaces sensitive values with placeholders. `found`: tag → count.
    mask(text: string, o: { off?: string[]; custom?: CustomTerm[] }, found?: Map<string, number>): string {
        const hits = findSensitive(text, o);
        if (!hits.length) return text;
        let out = "";
        let at = 0;
        for (const h of hits) {
            out += text.slice(at, h.start) + this.placeholderFor(h.value, h.tag);
            at = h.end;
            found?.set(h.tag, (found.get(h.tag) ?? 0) + 1);
        }
        return out + text.slice(at);
    }

    // Placeholders back to the real values (unknown ones stay as they are).
    reveal(text: string): string {
        if (!this.size || !text.includes("[")) return text;
        return text.replace(PLACEHOLDER, (m) => this.data.values[m] ?? m);
    }

    // The same through any JSON-like value (tool arguments, chunks, stored messages).
    revealDeep<T>(value: T): T {
        return mapStrings(value, (s) => this.reveal(s));
    }

    maskDeep<T>(value: T, o: { off?: string[]; custom?: CustomTerm[] }, found?: Map<string, number>): T {
        return mapStrings(value, (s) => this.mask(s, o, found));
    }

    // Reveals a stream of text deltas, holding back a placeholder that is
    // split across two deltas ("…[EMA" + "IL_1]…").
    revealer(): { push(delta: string): string; flush(): string } {
        let held = "";
        return {
            push: (delta: string) => {
                const text = held + delta;
                const open = text.lastIndexOf("[");
                if (open >= 0 && !text.slice(open).includes("]") && text.length - open <= 32) {
                    held = text.slice(open);
                    return this.reveal(text.slice(0, open));
                }
                held = "";
                return this.reveal(text);
            },
            flush: () => {
                const rest = held;
                held = "";
                return this.reveal(rest);
            },
        };
    }
}

export function mapStrings<T>(value: T, fn: (s: string) => string, depth = 0): T {
    if (typeof value === "string") return fn(value) as unknown as T;
    if (depth > 12 || value === null || typeof value !== "object") return value;
    if (Buffer.isBuffer(value) || value instanceof Date) return value;
    if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn, depth + 1)) as unknown as T;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        // Base64 images and file data are left alone.
        out[k] = k === "data" || k === "buffer" ? v : mapStrings(v, fn, depth + 1);
    }
    return out as T;
}
