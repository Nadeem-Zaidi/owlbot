import { decryptSecret, encryptSecret } from "../../service/agents/secrets";
import type { LLMMessage } from "../../types/llm_message";
import { customRegExp, DETECTORS, type CustomTerm, type DetectorId } from "./detect";
import { Vault, type VaultData } from "./vault";

// The privacy router. Before a turn leaves the server it checks the message
// for sensitive data and, by the user's setting:
//   mask   replaces each value with a placeholder ([EMAIL_1]); the model never
//          sees it, tools get the real value, the user sees it put back.
//   local  answers on a local model (Ollama on this server) instead. A chat
//          that went local stays local, so the private data in its history
//          never reaches a cloud model on a later turn.
// Messages are stored masked, so the database holds placeholders too.

export type PrivacyMode = "off" | "mask" | "local";
export type PrivacySettings = { mode: PrivacyMode; localProvider: string | null; offDetectors: DetectorId[]; customTerms: CustomTerm[] };
export type PrivacyRoute = "none" | "masked" | "local";

const MAX_TERMS = 50;

export class PrivacyError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
    }
}

type Repo = {
    settings(userId: string): Promise<{ mode: string; local_provider: string | null; off_detectors: string[]; custom_terms: CustomTerm[] } | null>;
    saveSettings(s: { user_id: string; mode: string; local_provider: string | null; off_detectors: string[]; custom_terms: CustomTerm[] }): Promise<void>;
    vault(sessionId: string, userId: string): Promise<string | null>;
    saveVault(sessionId: string, userId: string, encrypted: string): Promise<void>;
};

export type PrivacyDeps = {
    repo: Repo;
    // Local models this user can pick (the server's Ollama provider).
    localProviders(userId: string): Promise<{ id: string; label: string }[]>;
    // The provider saved a title it wrote from the masked chat; this saves the real one.
    setTitle?(sessionId: string, userId: string, title: string): Promise<void>;
};

type StoredVault = VaultData & { local?: boolean };

export class PrivacyService {
    constructor(private deps: PrivacyDeps) {}

    async settings(userId: string): Promise<PrivacySettings> {
        const row = await this.deps.repo.settings(userId);
        return {
            mode: (["off", "mask", "local"].includes(row?.mode ?? "") ? row!.mode : "off") as PrivacyMode,
            localProvider: row?.local_provider ?? null,
            offDetectors: (row?.off_detectors ?? []).filter((d): d is DetectorId => DETECTORS.some((x) => x.id === d)),
            customTerms: row?.custom_terms ?? [],
        };
    }

    // What the settings page shows: the settings, the detectors and the local models.
    async overview(userId: string) {
        const [settings, locals] = await Promise.all([this.settings(userId), this.deps.localProviders(userId).catch(() => [])]);
        return { settings, detectors: DETECTORS.map((d) => ({ id: d.id, label: d.label, tag: d.tag })), localModels: locals };
    }

    async save(userId: string, body: any): Promise<PrivacySettings> {
        const mode = body?.mode;
        if (!["off", "mask", "local"].includes(mode)) throw new PrivacyError('mode must be "off", "mask" or "local".');
        const offDetectors = Array.isArray(body?.offDetectors) ? body.offDetectors.filter((d: unknown) => DETECTORS.some((x) => x.id === d)) : [];
        const terms = Array.isArray(body?.customTerms) ? body.customTerms : [];
        if (terms.length > MAX_TERMS) throw new PrivacyError(`At most ${MAX_TERMS} private terms.`);
        const customTerms: CustomTerm[] = terms.map((t: any) => {
            const label = String(t?.label ?? "").trim().slice(0, 40) || "Private";
            const pattern = String(t?.pattern ?? "").trim().slice(0, 300);
            if (!pattern) throw new PrivacyError(`"${label}" has no text to look for.`);
            const term: CustomTerm = { label, pattern, ...(t?.regex === true ? { regex: true } : {}) };
            if (!customRegExp(term)) throw new PrivacyError(`"${label}": that isn't a valid regular expression.`);
            return term;
        });
        let localProvider = typeof body?.localProvider === "string" && body.localProvider ? body.localProvider : null;
        if (mode === "local") {
            const locals = await this.deps.localProviders(userId).catch(() => []);
            if (!locals.length) throw new PrivacyError("No local model is set up on this server (Ollama). Use \"mask\", or ask the admin to configure OLLAMA_MODEL.");
            if (!localProvider || !locals.some((l) => l.id === localProvider)) localProvider = locals[0].id;
        }
        await this.deps.repo.saveSettings({ user_id: userId, mode, local_provider: localProvider, off_detectors: offDetectors, custom_terms: customTerms });
        return { mode, localProvider, offDetectors, customTerms };
    }

    // "Try it" on the settings page: what the model would see.
    async preview(userId: string, text: unknown, draft?: unknown) {
        const s = draft ? { ...(await this.settings(userId)), ...(draft as Partial<PrivacySettings>) } : await this.settings(userId);
        const found = new Map<string, number>();
        const masked = new Vault().mask(String(text ?? "").slice(0, 20_000), { off: s.offDetectors, custom: s.customTerms }, found);
        return { masked, found: [...found].map(([tag, count]) => ({ tag, count })) };
    }

    private async loadVault(sessionId: string, userId: string): Promise<{ vault: Vault; local: boolean }> {
        const raw = await this.deps.repo.vault(sessionId, userId).catch(() => null);
        if (!raw) return { vault: new Vault(), local: false };
        try {
            const data = JSON.parse(decryptSecret(raw)) as StoredVault;
            return { vault: new Vault({ counters: data.counters ?? {}, values: data.values ?? {} }), local: data.local === true };
        } catch (err) {
            console.error("[privacy] couldn't read a chat's vault:", (err as Error).message);
            return { vault: new Vault(), local: false };
        }
    }

    // A turn's privacy handling, or null when there is nothing to do.
    async begin(userId: string, sessionId: string, input: LLMMessage): Promise<PrivacyTurn | null> {
        const [settings, { vault, local }] = await Promise.all([this.settings(userId), this.loadVault(sessionId, userId)]);
        if (settings.mode === "off" && !vault.size && !local) return null;
        // With the router off, the turn only puts back placeholders from earlier turns.
        return new PrivacyTurn(this.deps, userId, sessionId, settings, vault, local, input);
    }

    // Stored messages with their placeholders put back (chat history, exports).
    async reveal<T>(sessionId: string, userId: string, value: T): Promise<T> {
        const { vault } = await this.loadVault(sessionId, userId);
        return vault.size ? vault.revealDeep(value) : value;
    }
}

export class PrivacyTurn {
    route: PrivacyRoute = "none";
    readonly found = new Map<string, number>();
    private scanFound = new Map<string, number>();

    constructor(
        private deps: PrivacyDeps,
        private userId: string,
        private sessionId: string,
        readonly settings: PrivacySettings,
        private vault: Vault,
        private stickyLocal: boolean,
        private original: LLMMessage,
    ) {
        if (settings.mode !== "off") new Vault().maskDeep(original.content, this.opts, this.scanFound);
    }

    private get opts() {
        return { off: this.settings.offDetectors, custom: this.settings.customTerms };
    }

    // Sensitive values in this message (tag → count).
    get sensitive(): boolean {
        return this.scanFound.size > 0;
    }

    // Should this turn go to a local model? (The caller checks it can.)
    get wantsLocal(): string | null {
        if (this.settings.mode !== "local") return null;
        if (!this.sensitive && !this.stickyLocal) return null;
        return this.settings.localProvider;
    }

    // The turn runs on the local model: the message goes as written.
    useLocal(): LLMMessage {
        this.route = "local";
        if (!this.stickyLocal) { this.stickyLocal = true; this.vault.changed = true; }
        for (const [k, v] of this.scanFound) this.found.set(k, v);
        return this.original;
    }

    // The turn runs on a cloud model: mask what was found.
    useMask(): LLMMessage {
        if (this.settings.mode === "off" || !this.sensitive) return this.original;
        this.route = "masked";
        return { ...this.original, content: this.vault.maskDeep(this.original.content, this.opts, this.found) };
    }

    // For the run's tools: real values in, sensitive values out (cloud turns).
    get tools(): { reveal(args: Record<string, any>): Record<string, any>; conceal(output: unknown): unknown } {
        const conceal = this.route !== "local" && this.settings.mode !== "off";
        return {
            reveal: (args) => this.vault.revealDeep(args),
            conceal: (output) => (conceal ? this.vault.maskDeep(output, this.opts, this.found) : output),
        };
    }

    async save(): Promise<void> {
        if (!this.vault.changed) return;
        const data: StoredVault = { ...this.vault.toJSON(), ...(this.stickyLocal ? { local: true } : {}) };
        await this.deps.repo.saveVault(this.sessionId, this.userId, encryptSecret(JSON.stringify(data)));
        this.vault.changed = false;
    }

    // The turn's events with placeholders put back, after a notice the chat shows.
    async *wrap(stream: AsyncIterable<LLMMessage>): AsyncGenerator<LLMMessage, void, unknown> {
        const notice = () => ({ type: "privacy", route: this.route, found: [...this.found].map(([tag, count]) => ({ tag, count })) }) as unknown as LLMMessage;
        if (this.route !== "none") yield notice();
        const text = this.vault.revealer();
        const flushed = (): LLMMessage | null => {
            const rest = text.flush();
            return rest ? ({ type: "message", role: "assistant", content: [{ type: "text", text: rest }] } as unknown as LLMMessage) : null;
        };
        let sentFound = this.found.size;
        // Tools' results were masked too: say so before the turn ends.
        const endNotice = (): LLMMessage | null => {
            if (this.found.size === sentFound && !(this.route === "none" && this.found.size)) return null;
            if (this.route === "none") this.route = "masked";
            sentFound = this.found.size;
            return notice();
        };
        try {
            for await (const chunk of stream) {
                const c = chunk as any;
                if (c.isDone) {
                    const pending = flushed();
                    if (pending) yield pending;
                    const end = endNotice();
                    if (end) yield end;
                }
                if (c.type === "message" && c.role === "assistant" && Array.isArray(c.content) && !c.isDone) {
                    const content = c.content.map((p: any) => (p?.type === "text" && typeof p.text === "string" ? { ...p, text: text.push(p.text) } : this.vault.revealDeep(p)));
                    yield { ...c, content } as LLMMessage;
                    continue;
                }
                const pending = flushed();
                if (pending) yield pending;
                if (c.type === "session_title" && typeof c.content === "string") {
                    const title = this.vault.reveal(c.content);
                    if (title !== c.content) await this.deps.setTitle?.(this.sessionId, this.userId, title).catch(() => {});
                    yield { ...c, content: title } as LLMMessage;
                    continue;
                }
                yield this.vault.revealDeep(chunk);
            }
            const pending = flushed();
            if (pending) yield pending;
            const end = endNotice();
            if (end) yield end;
        } finally {
            await this.save().catch((err) => console.error("[privacy] couldn't save a chat's vault:", err?.message));
        }
    }
}
