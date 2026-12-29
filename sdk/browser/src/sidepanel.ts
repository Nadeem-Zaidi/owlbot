// The side panel: reads the page in the active tab, asks Owl Bot what to
// highlight, draws the highlights, and turns the page into Word documents
// saved to the user's Owl Bot storage.
import { Owl, OwlError, type LocalTools, type StoredFile } from "../../typescript/src/index";
import { owl } from "./owl";
import type { HighlightItem, HighlightResult, PageText, ToContent, ToPanel } from "./protocol";
import { loadSettings, originOf, readable, saveSettings, type Settings } from "./settings";

// ── categories and colours ───────────────────────────────────────────
const ATTENTION = [
    { key: "action", label: "Action needed", color: "rgba(255, 196, 0, .45)", hint: "things to do, deadlines, required steps" },
    { key: "cost", label: "Money & costs", color: "rgba(52, 199, 120, .35)", hint: "prices, fees, charges, renewals, refunds" },
    { key: "risk", label: "Risks & warnings", color: "rgba(255, 99, 99, .35)", hint: "warnings, restrictions, cancellation terms, privacy, anything easy to miss" },
    { key: "key", label: "Key points", color: "rgba(80, 160, 255, .35)", hint: "the most important facts and conclusions" },
];
const PALETTE = ["rgba(255, 196, 0, .45)", "rgba(80, 160, 255, .35)", "rgba(52, 199, 120, .35)", "rgba(255, 99, 99, .35)", "rgba(180, 120, 255, .35)", "rgba(255, 150, 60, .4)"];

type Found = { id: string; label: string; quote: string; reason: string };
type TabState = {
    url: string;
    labels: string[];      // index = category number on the page
    colors: string[];
    items: Found[];
    summary: string;
    missing: number;
    doc: StoredFile | null;
    docTitle: string;
};

// ── state ────────────────────────────────────────────────────────────
let settings: Settings;
let client: Owl;
let tab: chrome.tabs.Tab | null = null;
const tabs = new Map<number, TabState>();
let busy: { kind: "highlight" | "document"; abort: AbortController; status: string } | null = null;
let view: "main" | "settings" = "main";
let access: "unknown" | "ok" | "needed" | "restricted" = "unknown";
let error = "";
let models: { value: string; label: string; group: string }[] = [];
let docKind: "notes" | "summary" | "custom" = "summary";
// What the user is typing, kept across renders.
const draft = { ask: "", instruction: "", folder: "" };

const app = document.getElementById("app")!;

// ── small DOM helper ─────────────────────────────────────────────────
type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
        else if (k === "html") el.innerHTML = String(v);
        else if (k === "value") (el as HTMLInputElement).value = String(v);
        else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const kid of kids) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
    return el;
}
const icon = (path: string) => h("span", { class: "ico", html: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${path}</svg>` });
const ICONS = {
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    back: '<path d="M15 18l-6-6 6-6"/>',
    spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 17l.8 2.2L22 20l-2.2.8L19 23l-.8-2.2L16 20l2.2-.8z"/>',
    pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    doc: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h5"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    x: '<path d="M18 6L6 18M6 6l12 12"/>',
    cloud: '<path d="M18 10h-1.3A7 7 0 1 0 9 19h9a4.5 4.5 0 0 0 0-9z"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/>',
    lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
};

// ── page access ──────────────────────────────────────────────────────
const toPage = <T>(m: ToContent): Promise<T> => chrome.tabs.sendMessage(tab!.id!, m) as Promise<T>;

async function inject(): Promise<boolean> {
    if (!tab?.id || !readable(tab.url)) { access = "restricted"; return false; }
    try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
        access = "ok";
        return true;
    } catch {
        access = "needed";
        return false;
    }
}

async function allowSite() {
    const origin = tab?.url ? originOf(tab.url) : null;
    if (!origin) return;
    const ok = await chrome.permissions.request({ origins: [`${origin}/*`] });
    if (ok && (await inject())) error = "";
    render();
}

function stateFor(t: chrome.tabs.Tab): TabState {
    let s = tabs.get(t.id!);
    if (!s || s.url !== t.url) {
        s = { url: t.url ?? "", labels: [], colors: [], items: [], summary: "", missing: 0, doc: null, docTitle: cleanName(t.title ?? "") };
        tabs.set(t.id!, s);
    }
    return s;
}

async function refreshTab() {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (t?.id !== tab?.id || t?.url !== tab?.url) error = "";
    tab = t ?? null;
    access = !tab || !readable(tab.url) ? "restricted" : "unknown";
    if (access === "unknown" && tab?.url) {
        const origin = originOf(tab.url);
        access = origin && (await chrome.permissions.contains({ origins: [`${origin}/*`] })) ? "ok" : "unknown";
    }
    render();
}

// ── talking to Owl Bot ───────────────────────────────────────────────
function newClient() {
    client = new Owl({ apiKey: settings.apiKey, baseUrl: settings.serverUrl.replace(/\/+$/, "") });
}

const friendly = (err: unknown): string => {
    if ((err as Error)?.name === "AbortError") return "";
    if (err instanceof OwlError) {
        if (err.status === 401) return "Owl Bot didn't accept the API key. Check it in Settings.";
        return err.message;
    }
    const msg = String((err as Error)?.message ?? err);
    if (/Failed to fetch|NetworkError/i.test(msg)) return `Couldn't reach Owl Bot at ${settings.serverUrl}. Is the server running, and allowed in Settings?`;
    return msg;
};

// Runs a prompt on the chosen model or agent.
async function ask(input: string, instructions: string, o: { tools?: LocalTools; signal: AbortSignal; maxRounds?: number }) {
    const limits = { maxRounds: o.maxRounds ?? 3, maxMinutes: 5 };
    const t = settings.target;
    if (t.startsWith("a:")) {
        return client.agents.run({ agent: t.slice(2), input: `${instructions}\n\n${input}`, tools: o.tools, limits, signal: o.signal });
    }
    let model: string | undefined, provider: string | undefined;
    if (t.startsWith("m:")) [provider, model] = t.slice(2).split("|");
    return client.call({ input, instructions, model, provider, tools: o.tools, limits, signal: o.signal });
}

function pageForModel(p: PageText): string {
    const head = [`Title: ${p.title}`, `URL: ${p.url}`];
    if (p.selection) head.push(`The reader selected: "${p.selection}"`);
    if (p.truncated) head.push("(The page is long; only its first part is shown.)");
    return [...head, "", ...p.blocks.map((b) => `[${b.id}] ${b.text}`)].join("\n");
}

async function loadModels() {
    models = [];
    try {
        const [list, agents] = await Promise.all([client.models.list(), client.agents.list().catch(() => [])]);
        for (const m of list.models) models.push({ value: `m:${m.provider}|${m.model}`, label: m.model, group: m.source === "own_key" ? `Your keys · ${m.provider_label}` : "Models" });
        for (const a of agents) if (a.type === "agent" && a.available) models.push({ value: `a:${a.id}`, label: a.name, group: "Agents" });
    } catch {
        // Shown when a run fails; the picker keeps "Default model".
    }
    render();
}

// ── highlighting ─────────────────────────────────────────────────────
async function runHighlight(mode: "attention" | "custom", instruction = "") {
    if (busy || !tab?.id) return;
    if (!(await inject())) { render(); return; }
    const state = stateFor(tab);
    const abort = new AbortController();
    busy = { kind: "highlight", abort, status: "Reading the page…" };
    error = "";
    render();
    try {
        await toPage({ type: "clear" });
        Object.assign(state, { labels: mode === "attention" ? ATTENTION.map((a) => a.label) : [], colors: mode === "attention" ? ATTENTION.map((a) => a.color) : [], items: [], summary: "", missing: 0 });
        const page = await toPage<PageText>({ type: "extract" });
        if (!page.blocks.length) throw new Error("This page has no text Owl Bot can read.");

        const labelOf = (raw: unknown) => {
            if (mode === "attention") {
                const a = ATTENTION.find((x) => x.key === raw || x.label === raw);
                return (a ?? ATTENTION[3]).label;
            }
            const label = String(raw ?? "").trim().slice(0, 40) || "Match";
            if (!state.labels.includes(label)) {
                state.labels.push(label);
                state.colors.push(PALETTE[(state.labels.length - 1) % PALETTE.length]);
            }
            return label;
        };

        let n = 0;
        const tools: LocalTools = {
            add_highlights: {
                description: "Highlights passages on the page the reader is looking at.",
                parameters: {
                    type: "object",
                    properties: {
                        items: {
                            type: "array",
                            items: {
                                type: "object",
                                properties: {
                                    block: { type: "integer", description: "The [number] of the block the quote is in." },
                                    quote: { type: "string", description: "An exact span copied from that block, under 200 characters." },
                                    label: mode === "attention"
                                        ? { type: "string", enum: ATTENTION.map((a) => a.key) }
                                        : { type: "string", description: "A 1–3 word group name." },
                                    reason: { type: "string", description: "Why it matters, at most 12 words." },
                                },
                                required: ["block", "quote", "label", "reason"],
                            },
                        },
                    },
                    required: ["items"],
                },
                run: async ({ items }: { items?: { block?: number; quote?: string; label?: string; reason?: string }[] }) => {
                    const list = (Array.isArray(items) ? items : []).filter((i) => i && typeof i.quote === "string" && i.quote.trim());
                    const found: Found[] = [];
                    const req: HighlightItem[] = list.map((i) => {
                        const f: Found = { id: `h${++n}`, label: labelOf(i.label), quote: i.quote!.trim(), reason: String(i.reason ?? "").trim() };
                        found.push(f);
                        return { id: f.id, block: Number(i.block) || 0, quote: f.quote, category: state.labels.indexOf(f.label) };
                    });
                    const res = await toPage<HighlightResult & { error?: string }>({ type: "highlight", items: req, colors: state.colors });
                    if (res.error) throw new Error(res.error);
                    if (res.unsupported) throw new Error("This browser can't draw highlights (it needs Chrome or Edge 105+).");
                    const hit = new Set(res.found);
                    state.items.push(...found.filter((f) => hit.has(f.id)));
                    const lost = found.filter((f) => !hit.has(f.id));
                    state.missing = lost.length;
                    busy && (busy.status = `Highlighted ${state.items.length}…`);
                    render();
                    return lost.length
                        ? `Highlighted ${res.found.length}. These quotes weren't found on the page (copy them exactly, or skip them): ${lost.map((l) => JSON.stringify(l.quote)).join("; ")}`
                        : `Highlighted all ${res.found.length}.`;
                },
            },
        };

        const goal = mode === "attention"
            ? "Highlight what the reader needs to pay attention to, using these labels:\n" + ATTENTION.map((a) => `- ${a.key}: ${a.hint}`).join("\n")
            : `The reader asked: "${instruction}". Highlight only passages that match. Give each a short label that groups them; use at most 5 different labels.`;
        const instructions = [
            "You help a reader by highlighting passages on the web page they are reading. The page is given as numbered blocks: [n] text.",
            goal,
            "Call add_highlights once with every passage worth highlighting: usually 3–12, fewer on short pages, none if nothing matches. Each quote must be copied exactly from its block (a phrase or sentence, not a paraphrase).",
            "After the tool answers, reply with one short sentence on what you found. Don't repeat the quotes.",
        ].join("\n\n");

        busy.status = "Finding what matters…";
        render();
        const result = await ask(pageForModel(page), instructions, { tools, signal: abort.signal });
        state.summary = result.text.trim();
        if (!state.items.length && !state.summary) state.summary = "Nothing on this page matched.";
    } catch (err) {
        error = friendly(err);
    } finally {
        busy = null;
        render();
    }
}

async function clearHighlights() {
    if (!tab?.id) return;
    const state = stateFor(tab);
    Object.assign(state, { items: [], summary: "", missing: 0 });
    try { await toPage({ type: "clear" }); } catch { /* the page went away */ }
    render();
}

// ── Word documents ───────────────────────────────────────────────────
const cleanName = (s: string) => s.replace(/[\\/:*?"<>|#%{}~]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Owl Bot notes";
const today = () => new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

function notesMarkdown(page: { title: string; url: string }, s: TabState): string {
    const out = [`Notes from [${page.title || page.url}](${page.url}), ${today()}.`, ""];
    if (s.summary) out.push(`> ${s.summary}`, "");
    for (const label of s.labels) {
        const items = s.items.filter((i) => i.label === label);
        if (!items.length) continue;
        out.push(`## ${label}`, "");
        for (const i of items) out.push(`- “${i.quote}”${i.reason ? ` — ${i.reason}` : ""}`);
        out.push("");
    }
    return out.join("\n");
}

async function createDocument(form: { title: string; folder: string; instruction: string }) {
    if (busy || !tab?.id) return;
    const state = stateFor(tab);
    const abort = new AbortController();
    const title = form.title.trim() || cleanName(tab.title ?? "Owl Bot notes");
    const folder = form.folder.trim() || settings.folder || "Owl Bot";
    busy = { kind: "document", abort, status: docKind === "notes" ? "Saving your notes…" : "Reading the page…" };
    error = "";
    render();
    try {
        let markdown: string;
        if (docKind === "notes") {
            if (!state.items.length) throw new Error("Highlight the page first, or pick another kind of document.");
            markdown = notesMarkdown({ title: tab.title ?? "", url: tab.url ?? "" }, state);
        } else {
            if (!(await inject())) throw new Error("Owl Bot needs access to this page first.");
            const page = await toPage<PageText>({ type: "extract" });
            if (!page.blocks.length) throw new Error("This page has no text Owl Bot can read.");
            const want = docKind === "summary"
                ? "Write a clear, well-organised summary of this page: a short overview paragraph, then sections with headings for the main topics, with bullet points for the details that matter (facts, numbers, dates, steps, warnings)."
                : form.instruction.trim();
            if (!want) throw new Error("Say what the document should contain.");
            busy.status = "Writing the document…";
            render();
            const result = await ask(pageForModel(page), [
                "You write documents from the web page the reader is looking at. The page is given as numbered blocks; don't mention the numbers.",
                `The reader wants: ${want}`,
                "Reply with the document only, in Markdown (## headings, lists, tables where they help, **bold** for key terms). Don't add a top-level # title; it is added for you. Don't wrap it in a code block or add remarks before or after.",
            ].join("\n\n"), { signal: abort.signal, maxRounds: 1 });
            markdown = result.text.trim().replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i, "$1");
            if (!markdown) throw new Error("The model returned an empty document. Try again.");
        }
        busy.status = "Saving to your storage…";
        render();
        state.doc = await client.documents.createWord({ title, markdown, subtitle: tab.url, folder, filename: cleanName(title), signal: abort.signal });
        if (folder !== settings.folder) await saveSettings({ folder: (settings.folder = folder) });
    } catch (err) {
        error = friendly(err);
    } finally {
        busy = null;
        render();
    }
}

async function download(file: StoredFile) {
    try {
        const { filename, data } = await client.storage.download(file.key);
        const url = URL.createObjectURL(new Blob([data as Uint8Array<ArrayBuffer>], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }));
        h("a", { href: url, download: filename }).click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (err) {
        error = friendly(err);
        render();
    }
}

const openStorage = () => chrome.tabs.create({ url: `${settings.appUrl.replace(/\/+$/, "")}/file_explorer` });

// ── rendering ────────────────────────────────────────────────────────
function header(): HTMLElement {
    return h("header", { class: "top" },
        view === "settings"
            ? h("button", { class: "icon_btn", title: "Back", onclick: () => { view = "main"; render(); } }, icon(ICONS.back))
            : null,
        h("div", { class: "brand", html: owl(26, "hdr") + "<span>Owl Bot</span>" }),
        view === "main" ? h("button", { class: "icon_btn", title: "Settings", onclick: () => { view = "settings"; render(); } }, icon(ICONS.gear)) : null,
    );
}

function settingsView(): HTMLElement {
    const server = h("input", { type: "url", value: settings.serverUrl, placeholder: "http://localhost:3000", spellcheck: "false" });
    const key = h("input", { type: "password", value: settings.apiKey, placeholder: "sk-owl-…", autocomplete: "off", spellcheck: "false" });
    const appUrl = h("input", { type: "url", value: settings.appUrl, placeholder: "http://localhost:5173", spellcheck: "false" });
    const note = h("p", { class: "note" });
    const save = async () => {
        const origin = originOf(server.value.trim());
        if (!origin) { note.textContent = "The server address must start with http:// or https://."; note.className = "note bad"; return; }
        // Asked first, while the click still counts as the user's.
        const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
        if (!granted) { note.textContent = "Owl Bot needs permission to talk to your server."; note.className = "note bad"; return; }
        settings = { ...settings, serverUrl: server.value.trim().replace(/\/+$/, ""), apiKey: key.value.trim(), appUrl: appUrl.value.trim().replace(/\/+$/, "") || settings.appUrl };
        await saveSettings(settings);
        newClient();
        note.textContent = "Checking…";
        note.className = "note";
        try {
            await client.models.list();
            note.textContent = "Connected.";
            note.className = "note good";
            void loadModels();
            setTimeout(() => { view = "main"; render(); }, 600);
        } catch (err) {
            note.textContent = friendly(err);
            note.className = "note bad";
        }
    };
    return h("section", { class: "card settings" },
        h("h2", {}, "Connect to Owl Bot"),
        h("label", {}, "Server", server),
        h("label", {}, "API key", key, h("small", {}, "Create one in Owl Bot → Developer API. It stays on this computer.")),
        h("label", {}, "Web app", appUrl, h("small", {}, "Used for “Open Storage”.")),
        h("button", { class: "primary", onclick: save }, "Save and connect"),
        note,
    );
}

function pageCard(): HTMLElement {
    const host = tab?.url ? (() => { try { return new URL(tab!.url!).host; } catch { return ""; } })() : "";
    const body: Child[] = [];
    if (access === "restricted") body.push(h("p", { class: "muted" }, "Owl Bot can't read this kind of page (browser pages, extension stores and local files). Open a website to start."));
    else if (access === "needed") body.push(
        h("p", { class: "muted" }, "Owl Bot needs your permission to read this site."),
        h("button", { class: "secondary", onclick: allowSite }, icon(ICONS.lock), `Allow on ${host}`),
    );
    return h("section", { class: "page" },
        h("div", { class: "page_line" },
            tab?.favIconUrl ? h("img", { class: "fav", src: tab.favIconUrl, alt: "" }) : h("span", { class: "fav blank" }),
            h("div", { class: "page_text" },
                h("div", { class: "page_title", title: tab?.title ?? "" }, tab?.title || "No page"),
                h("div", { class: "page_host" }, host),
            ),
        ),
        ...body,
    );
}

function modelPicker(): HTMLElement {
    const sel = h("select", { class: "picker", title: "Model or agent", onchange: async (e: Event) => saveSettings({ target: (settings.target = (e.target as HTMLSelectElement).value) }) });
    sel.append(h("option", { value: "default" }, "Default model"));
    const groups = new Map<string, HTMLOptGroupElement>();
    for (const m of models) {
        let g = groups.get(m.group);
        if (!g) { g = h("optgroup", { label: m.group }); groups.set(m.group, g); sel.append(g); }
        g.append(h("option", { value: m.value }, m.label));
    }
    if (settings.target !== "default" && !models.some((m) => m.value === settings.target)) {
        sel.append(h("option", { value: settings.target }, settings.target.replace(/^[am]:([^|]*\|)?/, "")));
    }
    sel.value = settings.target;
    return h("div", { class: "picker_row" }, h("span", { class: "muted" }, "Using"), sel);
}

function highlightCard(state: TabState | null): HTMLElement {
    const running = busy?.kind === "highlight";
    const disabled = !!busy || access === "restricted";
    const ask = h("textarea", { "data-key": "ask", rows: "2", value: draft.ask, placeholder: "Or describe what to highlight, e.g. “anything about refunds”", disabled, oninput: (e: Event) => { draft.ask = (e.target as HTMLTextAreaElement).value; } });
    const go = () => { const v = draft.ask.trim(); if (v) void runHighlight("custom", v); };
    ask.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); go(); } });

    const results: Child[] = [];
    if (state && (state.items.length || state.summary)) {
        if (state.summary) results.push(h("p", { class: "summary" }, state.summary));
        state.labels.forEach((label, i) => {
            const items = state.items.filter((it) => it.label === label);
            if (!items.length) return;
            results.push(h("div", { class: "group" },
                h("div", { class: "group_head" }, h("span", { class: "swatch", style: `background:${state.colors[i]}` }), label, h("span", { class: "count" }, String(items.length))),
                ...items.map((it) => h("button", { class: "hit", title: "Show on the page", onclick: () => toPage({ type: "reveal", id: it.id }).catch(() => undefined) },
                    h("span", { class: "quote" }, it.quote.length > 180 ? it.quote.slice(0, 177) + "…" : it.quote),
                    it.reason ? h("span", { class: "reason" }, it.reason) : null,
                )),
            ));
        });
        if (state.missing) results.push(h("p", { class: "muted small" }, `${state.missing} more couldn't be found on the page.`));
        if (state.items.length) results.push(h("button", { class: "link", onclick: clearHighlights }, icon(ICONS.x), "Clear highlights"));
    }

    return h("section", { class: "card" },
        h("h2", {}, icon(ICONS.spark), "Highlight"),
        h("button", { class: "primary big", disabled, onclick: () => runHighlight("attention") },
            running ? h("span", { class: "spinner" }) : icon(ICONS.spark),
            running ? busy!.status : "What needs my attention?"),
        h("div", { class: "legend" }, ...ATTENTION.map((a) => h("span", {}, h("span", { class: "swatch", style: `background:${a.color}` }), a.label))),
        h("div", { class: "ask" }, ask, h("button", { class: "icon_btn send", title: "Highlight", disabled, onclick: go }, icon(ICONS.pen))),
        running ? h("button", { class: "link stop", onclick: () => busy?.abort.abort() }, icon(ICONS.stop), "Stop") : null,
        ...results,
    );
}

function documentCard(state: TabState | null): HTMLElement {
    const running = busy?.kind === "document";
    const disabled = !!busy || access === "restricted";
    const kinds: [typeof docKind, string, string][] = [
        ["summary", "Summary of this page", "Owl Bot writes a structured summary."],
        ["notes", "My highlights as notes", state?.items.length ? `${state.items.length} highlights, grouped.` : "Highlight the page first."],
        ["custom", "Something else", "Describe the document you want."],
    ];
    const title = h("input", { "data-key": "title", type: "text", value: state?.docTitle ?? "", placeholder: "Document title", disabled, oninput: (e: Event) => { if (state) state.docTitle = (e.target as HTMLInputElement).value; } });
    const folder = h("input", { "data-key": "folder", type: "text", value: draft.folder || settings.folder, placeholder: "Owl Bot", disabled, oninput: (e: Event) => { draft.folder = (e.target as HTMLInputElement).value; } });
    const instruction = h("textarea", { "data-key": "instruction", rows: "3", value: draft.instruction, placeholder: "e.g. “a checklist of the steps, with the requirements for each”", disabled, oninput: (e: Event) => { draft.instruction = (e.target as HTMLTextAreaElement).value; } });

    const saved = state?.doc;
    return h("section", { class: "card" },
        h("h2", {}, icon(ICONS.doc), "Create a Word document"),
        h("div", { class: "kinds" }, ...kinds.map(([k, label, hint]) => h("label", { class: `kind${docKind === k ? " on" : ""}` },
            h("input", { type: "radio", name: "kind", checked: docKind === k, disabled, onchange: () => { docKind = k; render(); } }),
            h("span", {}, h("b", {}, label), h("small", {}, hint)),
        ))),
        docKind === "custom" ? instruction : null,
        h("div", { class: "row2" }, h("label", {}, "Title", title), h("label", {}, "Folder", folder)),
        h("button", { class: "primary", disabled: disabled || (docKind === "notes" && !state?.items.length), onclick: () => createDocument({ title: title.value, folder: folder.value, instruction: draft.instruction }) },
            running ? h("span", { class: "spinner" }) : icon(ICONS.cloud),
            running ? busy!.status : "Create and save to my storage"),
        running ? h("button", { class: "link stop", onclick: () => busy?.abort.abort() }, icon(ICONS.stop), "Stop") : null,
        saved ? h("div", { class: "saved" },
            h("div", { class: "saved_icon" }, icon(ICONS.doc)),
            h("div", { class: "saved_text" },
                h("b", {}, saved.filename),
                h("small", {}, `Saved to Storage › ${saved.folder}${saved.indexed ? " · searchable in chats" : ""}`),
            ),
            h("div", { class: "saved_actions" },
                h("button", { class: "icon_btn", title: "Download", onclick: () => download(saved) }, icon(ICONS.download)),
                h("button", { class: "icon_btn", title: "Open Storage", onclick: openStorage }, icon(ICONS.cloud)),
            ),
        ) : null,
    );
}

function render() {
    const scroll = app.scrollTop;
    // Keep the caret where it was in the field being typed in.
    const focused = document.activeElement as HTMLInputElement | null;
    const key = focused?.dataset?.key;
    const caret = key ? [focused!.selectionStart, focused!.selectionEnd] : null;
    app.replaceChildren(header());
    if (view === "settings" || !settings.apiKey) {
        if (!settings.apiKey && view === "main") app.append(h("div", { class: "welcome", html: owl(72, "welcome", { blink: true }) }, h("h1", {}, "Hoo's reading?"), h("p", { class: "muted" }, "Owl Bot highlights what needs your attention on any page, and turns pages into Word documents in your storage.")));
        app.append(settingsView());
        return;
    }
    const state = tab?.id !== undefined && access !== "restricted" ? stateFor(tab) : null;
    app.append(pageCard());
    if (error) app.append(h("div", { class: "error" }, error, h("button", { class: "icon_btn", title: "Dismiss", onclick: () => { error = ""; render(); } }, icon(ICONS.x))));
    if (access !== "restricted") app.append(highlightCard(state), documentCard(state));
    app.append(modelPicker());
    app.scrollTop = scroll;
    const again = key ? app.querySelector<HTMLInputElement>(`[data-key="${key}"]`) : null;
    if (again && !again.disabled) {
        again.focus();
        if (caret) again.setSelectionRange(caret[0], caret[1]);
    }
}

// ── start ────────────────────────────────────────────────────────────
async function handle(m: ToPanel | null) {
    if (!m || m.type !== "run") return;
    await refreshTab();
    if (m.mode === "attention") void runHighlight("attention");
    else void runHighlight("custom", `passages like this one: "${m.text.slice(0, 300)}"`);
}

async function start() {
    settings = await loadSettings();
    newClient();
    await refreshTab();
    if (settings.apiKey) void loadModels();
    chrome.tabs.onActivated.addListener(() => void refreshTab());
    chrome.tabs.onUpdated.addListener((id, info) => { if (id === tab?.id && (info.url || info.status === "complete" || info.title)) void refreshTab(); });
    chrome.tabs.onRemoved.addListener((id) => tabs.delete(id));
    chrome.windows.onFocusChanged.addListener(() => void refreshTab());
    chrome.runtime.onMessage.addListener((m: ToPanel, _sender, reply) => {
        if (m?.type !== "run") return false;
        reply(true);
        void handle(m);
        return false;
    });
    // A right-click run that opened the panel.
    void handle(await chrome.runtime.sendMessage({ type: "panel-ready" }).catch(() => null));
}

void start();
