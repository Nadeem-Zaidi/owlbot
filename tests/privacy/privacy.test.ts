// Privacy router: detectors, the placeholder vault, and the real runtime
// masking a chat turn (cloud model) or keeping it on the local model.
process.env.AGENT_SECRETS_KEY ??= "test-key-for-privacy-tests-0123456789abcdef";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findSensitive, luhn, verhoeff } from "../../src/core/privacy/detect";
import { Vault } from "../../src/core/privacy/vault";
import { PrivacyService } from "../../src/core/privacy/privacy_service";
import { AgentRuntime } from "../../src/core/runtime/agent_runtime";
import { SessionLanes } from "../../src/core/runtime/session_lanes";
import { runToolset } from "../../src/llms/tool_runner";

// A valid Aadhaar-format number: 11 digits + the Verhoeff check digit.
function withCheckDigit(base: string): string {
    for (let d = 0; d <= 9; d++) if (verhoeff(base + d)) return base + d;
    throw new Error("unreachable");
}
const AADHAAR = withCheckDigit("23456789012");
const tags = (text: string, o = {}) => findSensitive(text, o).map((f) => `${f.tag}:${f.value}`);

describe("privacy detectors", () => {
    it("finds personal data, with checksums against look-alikes", () => {
        assert.ok(luhn("4111111111111111"));
        assert.deepEqual(tags("mail nadeem@example.com or call +91 98765 43210"), ["EMAIL:nadeem@example.com", "PHONE:+91 98765 43210"]);
        assert.deepEqual(tags(`PAN ABCPE1234F, Aadhaar ${AADHAAR.slice(0, 4)} ${AADHAAR.slice(4, 8)} ${AADHAAR.slice(8)}`), ["PAN:ABCPE1234F", `AADHAAR:${AADHAAR.slice(0, 4)} ${AADHAAR.slice(4, 8)} ${AADHAAR.slice(8)}`]);
        assert.deepEqual(tags("card 4111 1111 1111 1111"), ["CARD:4111 1111 1111 1111"]);
        assert.deepEqual(tags("order 4111 1111 1111 1112 and invoice 2026-12-27 and 1234567890"), []);
        assert.deepEqual(tags("key sk-proj-abcdefghijklmnopqrstuvwx1234"), ["SECRET:sk-proj-abcdefghijklmnopqrstuvwx1234"]);
        assert.deepEqual(tags("IFSC HDFC0001234 · mobile 9876543210"), ["IFSC:HDFC0001234", "PHONE:9876543210"]);
        // Turned off detectors and the user's own terms.
        assert.deepEqual(tags("a@b.co about Project Falcon", { off: ["email"], custom: [{ label: "Codename", pattern: "project falcon" }] }), ["CODENAME:Project Falcon"]);
    });

    it("gives each value one placeholder per chat and puts it back, also mid-stream", () => {
        const v = new Vault();
        const found = new Map<string, number>();
        const masked = v.mask("Email a@b.co, then a@b.co again; cc c@d.io", {}, found);
        assert.equal(masked, "Email [EMAIL_1], then [EMAIL_1] again; cc [EMAIL_2]");
        assert.equal(found.get("EMAIL"), 3);
        assert.equal(v.reveal("Sent to [EMAIL_2] and [EMAIL_9]"), "Sent to c@d.io and [EMAIL_9]");
        const r = v.revealer();
        const out = ["I wrote to [EM", "AIL_1", "] and [", "EMAIL_2] ok"].map((d) => r.push(d)).join("") + r.flush();
        assert.equal(out, "I wrote to a@b.co and c@d.io ok");
        assert.deepEqual(v.revealDeep({ to: "[EMAIL_1]", data: "[EMAIL_1]" }), { to: "a@b.co", data: "[EMAIL_1]" });
    });
});

// ── the runtime with a fake model and an in-memory privacy store ──

type Settings = { mode: string; local_provider: string | null; off_detectors: string[]; custom_terms: any[] };
function setup(mode: "mask" | "local", locals = [{ id: "gemma", label: "Local Gemma" }]) {
    const store = { settings: new Map<string, Settings>(), vaults: new Map<string, string>(), titles: [] as string[] };
    store.settings.set("u1", { mode, local_provider: mode === "local" ? "gemma" : null, off_detectors: [], custom_terms: [] });
    const privacy = new PrivacyService({
        repo: {
            settings: async (u) => store.settings.get(u) ?? null,
            saveSettings: async (s) => { store.settings.set(s.user_id, s); },
            vault: async (sid) => store.vaults.get(sid) ?? null,
            saveVault: async (sid, _u, enc) => { store.vaults.set(sid, enc); },
        },
        localProviders: async () => locals,
        setTitle: async (_s, _u, title) => { store.titles.push(title); },
    });
    const seen: { provider: string; input: any; toolResult?: unknown }[] = [];
    // A model that echoes the placeholder it got, split across deltas, calls a tool with it, and writes a title.
    const fakeLlm = (name: string) => ({
        getProvider: () => name, getModel: () => `${name}-model`, getModels: () => [`${name}-model`], supportsTools: () => true,
        chat: async () => ({}) as any, summarizeChat: async () => "",
        async *chatStream(messages: any[], _u: string, _s: string, _k: string, _sig: AbortSignal, _m?: string, run?: any) {
            const text = messages[0].content[0].text as string;
            seen.push({ provider: name, input: text });
            const tools = runToolset({
                getAll: () => [],
                executeTool: async (_n: string, args: any) => `CRM record for ${args.email}: phone 9876543210`,
            }, run);
            seen.at(-1)!.toolResult = await tools.executeTool("crm_lookup", { email: text.match(/\[EMAIL_\d+\]|\S+@\S+/)?.[0] ?? "" }, {} as any);
            const ph = text.match(/\[EMAIL_\d+\]/)?.[0] ?? "none";
            yield { type: "message", role: "assistant", content: [{ type: "text", text: `Replying to ${ph.slice(0, 4)}` }] };
            yield { type: "message", role: "assistant", content: [{ type: "text", text: `${ph.slice(4)} now.` }] };
            yield { type: "session_title", content: `Mail to ${ph}` };
            yield { content: "", isDone: true };
        },
    });
    const runtime = new AgentRuntime({
        messageService: { isSessionValid: async () => true } as any,
        providers: new Map([["openai", fakeLlm("openai")], ["gemma", fakeLlm("gemma")]]) as any,
        defaultProvider: "openai" as any,
        lanes: new SessionLanes(),
        privacy,
    });
    const turn = async (sessionId: string, text: string) => {
        const prepared = await runtime.prepare({ channel: "web", userId: "u1", sessionId, input: { type: "message", role: "user", content: [{ type: "text", text }] } as any });
        if ("blocked" in prepared) throw new Error(prepared.blocked);
        const chunks: any[] = [];
        for await (const c of prepared.stream(new AbortController().signal)) chunks.push(c);
        return { chunks, text: chunks.filter((c) => c.type === "message").map((c) => c.content[0].text).join(""), notices: chunks.filter((c) => c.type === "privacy") };
    };
    return { privacy, store, seen, turn };
}

describe("privacy router in the runtime", () => {
    it("masks for the cloud model, gives tools real values, and shows the user real values", async () => {
        const { seen, turn, store, privacy } = setup("mask");
        const r = await turn("s1", "Write to nadeem@example.com about the invoice");
        assert.equal(seen[0].provider, "openai");
        assert.equal(seen[0].input, "Write to [EMAIL_1] about the invoice");
        // The tool got the real address; what went back to the model was masked again.
        assert.equal(seen[0].toolResult, "CRM record for [EMAIL_1]: phone [PHONE_1]");
        assert.equal(r.text, "Replying to nadeem@example.com now.");
        assert.deepEqual(r.notices[0], { type: "privacy", route: "masked", found: [{ tag: "EMAIL", count: 1 }] });
        assert.equal(r.notices.at(-1).found.find((f: any) => f.tag === "PHONE")?.count, 1);
        // The closing notice comes before the end of the turn, so the chat can still show it.
        assert.ok(r.chunks.indexOf(r.notices.at(-1)) < r.chunks.findIndex((c) => c.isDone));
        assert.deepEqual(store.titles, ["Mail to nadeem@example.com"]);
        // Stored (masked) history comes back readable.
        const stored = [{ role: "user", content: [{ type: "text", text: "Write to [EMAIL_1]" }] }];
        assert.equal((await privacy.reveal("s1", "u1", stored))[0].content[0].text, "Write to nadeem@example.com");
        // The vault is stored encrypted.
        assert.ok(store.vaults.get("s1")?.startsWith("enc:v1:"));
        assert.ok(!store.vaults.get("s1")!.includes("nadeem"));
        // A later message without the address still gets its placeholder put back.
        const later = await turn("s1", "And to [EMAIL_1] again");
        assert.equal(later.text, "Replying to nadeem@example.com now.");
    });

    it("answers sensitive chats on the local model, and keeps the chat there", async () => {
        const { seen, turn } = setup("local");
        const r = await turn("s2", "My PAN is ABCPE1234F, file my taxes");
        assert.equal(seen[0].provider, "gemma");
        assert.equal(seen[0].input, "My PAN is ABCPE1234F, file my taxes");
        assert.equal(r.notices[0].route, "local");
        await turn("s2", "what next?");
        assert.equal(seen[1].provider, "gemma", "a chat that went local stays local");
        await turn("s3", "what's the weather?");
        assert.equal(seen[2].provider, "openai", "other chats without private data use the cloud model");
    });

    it("falls back to masking when no local model is available", async () => {
        const { seen, turn, store } = setup("local", []);
        store.settings.get("u1")!.local_provider = "ollama"; // removed since it was chosen
        await turn("s4", "mail me at x@y.io");
        assert.equal(seen[0].provider, "openai");
        assert.equal(seen[0].input, "mail me at [EMAIL_1]");
    });

    it("validates settings and previews masking", async () => {
        const { privacy } = setup("mask", []);
        await assert.rejects(privacy.save("u1", { mode: "local" }), /No local model/);
        await assert.rejects(privacy.save("u1", { mode: "mask", customTerms: [{ label: "x", pattern: "(", regex: true }] }), /valid regular expression/);
        const saved = await privacy.save("u1", { mode: "mask", offDetectors: ["phone", "bogus"], customTerms: [{ label: "Client", pattern: "Acme Corp" }] });
        assert.deepEqual(saved.offDetectors, ["phone"]);
        const p = await privacy.preview("u1", "Acme Corp, 9876543210, a@b.co");
        assert.equal(p.masked, "[CLIENT_1], 9876543210, [EMAIL_1]");
    });
});
