// The chat panel. Talks to the extension (src/chat.ts) with postMessage; keeps
// its transcript in the webview state so it survives the panel being hidden
// or VS Code reloading.
import { Marked, type Tokens } from "marked";
import hljs from "highlight.js/lib/common";
import type { ChatSummary, ContextChip, FromView, ImageAttachment, Mode, PlanStep, ProcessView, Target, ToView, ViewState } from "../src/protocol";
import { gluon } from "./gluon";

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): any; setState(s: unknown): void };
const vscode = acquireVsCodeApi();
const send = (m: FromView) => vscode.postMessage(m);

// ── transcript ─────────────────────────────────────────────────────────
type Item =
    | { k: "user"; text: string; chips: string[]; turn: number }
    | { k: "bot"; md: string; turn: number }
    | { k: "activity"; line: string; turn: number }
    | { k: "command"; id?: string; command: string; exitCode: number | null; output: string; turn: number; running?: boolean; timedOut?: boolean; started?: number; ms?: number }
    | { k: "plan"; steps: PlanStep[]; turn: number }
    | { k: "approval"; id: string; kind: "edit" | "command"; title: string; detail: string; canAlways: boolean; turn: number; answer?: string }
    | { k: "done"; turn: number; model: string; tokens: number | null; costUsd?: number | null; byok?: boolean; files: string[]; stopped?: boolean; undone?: boolean }
    | { k: "error"; message: string; action?: "billing" | "setKey" }
    | { k: "notice"; text: string };

type Saved = { items?: Item[]; draft?: string; images?: ImageAttachment[] };
const saved = vscode.getState() as Saved | undefined;
let items: Item[] = saved?.items ?? [];
// A question left open when the panel was closed can't be answered any more.
for (const it of items) {
    if (it.k === "approval" && !it.answer) it.answer = "no";
    if (it.k === "command" && it.running) it.running = false; // the panel was closed while it ran
}
let procs: ProcessView[] = [];
let state: ViewState | null = null;
let chips: ContextChip[] = [];
let useActive = true;
let images: ImageAttachment[] = saved?.images ?? [];
// A message typed while an answer runs: sent when it ends.
let queued: { text: string; images: ImageAttachment[] } | null = null;

let saveTimer: number | undefined;
const save = () => {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => vscode.setState({ items, draft: input.value, images } satisfies Saved), 300);
};

// ── markdown ───────────────────────────────────────────────────────────
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const FILE_REF = /^[\w@.\-/\\]+\.[A-Za-z0-9]{1,8}(?::\d+)?$/;

const marked = new Marked({
    gfm: true,
    breaks: false,
    renderer: {
        // Raw HTML in answers is shown as text, never run.
        html: ({ text }: Tokens.HTML | Tokens.Tag) => esc(text),
        code: ({ text, lang }: Tokens.Code) => {
            const language = (lang ?? "").trim().split(/\s+/)[0].toLowerCase();
            let body = esc(text);
            if (language && hljs.getLanguage(language)) {
                try { body = hljs.highlight(text, { language, ignoreIllegals: true }).value; } catch { /* plain */ }
            }
            return `<div class="code"><div class="code__bar"><span>${esc(language || "text")}</span><span class="code__acts"><button class="code__btn" data-insert title="Insert at the cursor in the editor">Insert</button><button class="code__btn" data-copy>Copy</button></span></div><pre><code class="hljs">${body}</code></pre></div>`;
        },
        codespan: ({ text }: Tokens.Codespan) => {
            const raw = text.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
            return FILE_REF.test(raw) ? `<a class="fileref" data-file="${esc(raw)}"><code>${text}</code></a>` : `<code>${text}</code>`;
        },
    },
});
const md = (s: string) => marked.parse(s, { async: false }) as string;

const diffHtml = (detail: string) => detail.split("\n").map((l) => {
    const cls = l.startsWith("+ ") ? "add" : l.startsWith("- ") ? "del" : l.startsWith("@@") ? "hunk" : "ctx";
    return `<div class="diff__${cls}">${esc(l) || "&nbsp;"}</div>`;
}).join("");

const money = (usd: number) => (usd > 0 && usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`);
const ago = (t: number) => {
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    const d = Math.floor(s / 86400);
    return d === 1 ? "yesterday" : d < 30 ? `${d} days ago` : new Date(t).toLocaleDateString();
};

// ── slash commands ─────────────────────────────────────────────────────
const SLASH: { cmd: string; args?: string; help: string }[] = [
    { cmd: "/new", help: "Start a new chat" },
    { cmd: "/history", help: "Past chats of this project" },
    { cmd: "/retry", help: "Ask the last message again" },
    { cmd: "/mode", args: "ask | edits | auto", help: "How much Gluon asks first" },
    { cmd: "/model", help: "Pick the model or agent" },
    { cmd: "/add", help: "Add files, an image, terminal output or problems" },
    { cmd: "/export", help: "Open this chat as Markdown" },
    { cmd: "/rules", help: "Edit the project's allow / deny rules" },
    { cmd: "/credit", help: "Open Plan & credit" },
    { cmd: "/clear", help: "Clear the panel (same as /new)" },
    { cmd: "/help", help: "Commands and shortcuts" },
];
const HELP = [
    "**Commands**",
    ...SLASH.map((s) => `- \`${s.cmd}${s.args ? ` ${s.args}` : ""}\` — ${s.help}`),
    "",
    "**Shortcuts**",
    "- `Enter` send · `Shift+Enter` new line · `Esc` stop the answer",
    "- Type `@` to add a file · paste or drop an image into the box",
    "- `Ctrl+Alt+L` adds the editor's (or terminal's) selection · `Ctrl+Alt+O` opens this panel",
    "- A message sent while Gluon works waits and goes when the answer ends.",
].join("\n");

// ── layout ─────────────────────────────────────────────────────────────
const app = document.getElementById("app")!;
app.innerHTML = `
<header class="top">
  <div class="brand">${gluon(26, "brand")}<span>Gluon</span><button id="folder" class="folder" hidden></button></div>
  <div class="modes" role="radiogroup" aria-label="Mode">
    <button data-mode="ask" title="Every edit and command asks first">Ask</button>
    <button data-mode="edits" title="File edits run without asking, commands ask">Edits</button>
    <button data-mode="auto" title="Edits and commands run without asking (deny rules still apply)">Auto</button>
  </div>
</header>
<div id="banner"></div>
<main id="log" class="log"></main>
<section id="history" class="history" hidden></section>
<div id="thinking" class="thinking" hidden>${gluon(22, "think", { flow: true })}<span>Thinking</span><i></i><i></i><i></i></div>
<footer class="composer">
  <div id="slash" class="slash" hidden></div>
  <div id="procs" class="procs" hidden></div>
  <div id="queued" class="queued" hidden></div>
  <div id="chips" class="chips"></div>
  <div id="images" class="images"></div>
  <div class="box" id="box">
    <textarea id="input" rows="1" placeholder="Ask Gluon, or describe a change… (/ for commands, @ for files)"></textarea>
    <div class="box__bar">
      <button id="attach" class="iconbtn" title="Add files, an image, terminal output or problems">
        <svg viewBox="0 0 16 16" width="14" height="14"><path fill="currentColor" d="M8 2.5a.75.75 0 0 1 .75.75v4h4a.75.75 0 0 1 0 1.5h-4v4a.75.75 0 0 1-1.5 0v-4h-4a.75.75 0 0 1 0-1.5h4v-4A.75.75 0 0 1 8 2.5z"/></svg>
      </button>
      <label class="picker" title="Model or agent">
        <svg viewBox="0 0 16 16" width="13" height="13"><path fill="currentColor" d="M8 1.5 9.6 5l3.9.4-2.9 2.6.8 3.8L8 9.9l-3.4 1.9.8-3.8L2.5 5.4 6.4 5z"/></svg>
        <select id="target"></select>
        <svg class="picker__chev" viewBox="0 0 16 16" width="11" height="11"><path fill="currentColor" d="M3.5 6 8 10.5 12.5 6z"/></svg>
      </label>
      <span class="hint" id="hint">⏎ send · ⇧⏎ new line</span>
      <button id="go" class="go" title="Send (Enter)"></button>
    </div>
  </div>
</footer>`;

const log = document.getElementById("log")!;
const input = document.getElementById("input") as HTMLTextAreaElement;
const go = document.getElementById("go") as HTMLButtonElement;
const targetSel = document.getElementById("target") as HTMLSelectElement;
const banner = document.getElementById("banner")!;
const chipsEl = document.getElementById("chips")!;
const imagesEl = document.getElementById("images")!;
const slashEl = document.getElementById("slash")!;
const queuedEl = document.getElementById("queued")!;
const procsEl = document.getElementById("procs")!;
const historyEl = document.getElementById("history")!;
const folderBtn = document.getElementById("folder") as HTMLButtonElement;
const hint = document.getElementById("hint")!;
const box = document.getElementById("box")!;
input.value = saved?.draft ?? "";

// ── rendering ──────────────────────────────────────────────────────────
const nodes: HTMLElement[] = [];
const thinking = document.getElementById("thinking")!;
const SEND_ICON = `<svg viewBox="0 0 16 16" width="15" height="15"><path fill="currentColor" d="M8 2.2c.3 0 .6.1.8.4l4.3 4.3a1.1 1.1 0 0 1-1.6 1.6L9.1 6.1V13a1.1 1.1 0 0 1-2.2 0V6.1L4.5 8.5a1.1 1.1 0 0 1-1.6-1.6l4.3-4.3c.2-.3.5-.4.8-.4z"/></svg>`;
const STOP_ICON = `<svg viewBox="0 0 16 16" width="12" height="12"><rect x="2" y="2" width="12" height="12" rx="3" fill="currentColor"/></svg>`;

// The answer's text (all bot parts of a turn), for "Copy answer".
const answerText = (turn: number) => items.filter((it): it is Extract<Item, { k: "bot" }> => it.k === "bot" && it.turn === turn).map((it) => it.md.trim()).join("\n\n");
const lastDone = () => lastIndex((it) => it.k === "done");

function itemHtml(it: Item, i: number): string {
    switch (it.k) {
        case "user":
            return `${it.chips.length ? `<div class="user__chips">${it.chips.map((c) => `<span class="chip chip--sent">${esc(c)}</span>`).join("")}</div>` : ""}<div class="user__text">${esc(it.text)}</div>`;
        case "bot":
            return md(it.md);
        case "activity":
            return `<span class="dot"></span>${esc(it.line)}`;
        case "command": {
            if (it.running) {
                const secs = it.started ? Math.round((Date.now() - it.started) / 1000) : 0;
                return `<details open><summary><span class="cmd__badge run"><i class="spin"></i></span><code>$ ${esc(it.command)}</code><span class="cmd__time">${secs ? `${secs}s` : "running"}</span></summary><pre class="cmd__out cmd__out--live">${esc(it.output || "…")}</pre></details>`;
            }
            const ok = it.exitCode === 0;
            const time = it.ms ? `${it.ms < 10_000 ? (it.ms / 1000).toFixed(1) : Math.round(it.ms / 1000)}s` : "";
            return `<details${ok ? "" : " open"}><summary><span class="cmd__badge ${ok ? "ok" : "bad"}">${it.timedOut ? "⏱" : it.exitCode ?? "?"}</span><code>$ ${esc(it.command)}</code>${time ? `<span class="cmd__time">${time}${it.timedOut ? " · timed out" : ""}</span>` : ""}</summary><pre class="cmd__out">${esc(it.output || "(no output)")}</pre></details>`;
        }
        case "plan":
            return `<div class="card__title">Plan</div>${it.steps.map((s) => `<div class="plan__step plan__step--${s.status}"><span class="plan__mark">${s.status === "done" ? "✓" : s.status === "in_progress" ? "▸" : "○"}</span>${esc(s.step)}</div>`).join("")}`;
        case "approval": {
            const isEdit = it.kind === "edit";
            const body = isEdit ? `<div class="diff">${diffHtml(it.detail)}</div>` : `<pre class="cmd__line">$ ${esc(it.detail)}</pre>`;
            const status = it.answer
                ? `<div class="approval__status approval__status--${it.answer === "no" ? "no" : "yes"}">${it.answer === "no" ? (isEdit ? "✗ Rejected" : "✗ Skipped") : it.answer === "always" ? (isEdit ? "✓ Accepted — edits won't ask again" : "✓ Allowed from now on") : isEdit ? "✓ Accepted" : "✓ Ran"}</div>`
                : `<div class="approval__actions">
                     <button class="btn btn--primary" data-answer="yes">${isEdit ? "Accept" : "Run"}</button>
                     <button class="btn" data-answer="no">${isEdit ? "Reject" : "Skip"}</button>
                     ${it.canAlways ? `<button class="btn btn--ghost" data-answer="always">${isEdit ? "Accept all edits" : "Always allow"}</button>` : ""}
                   </div>${isEdit ? `<div class="approval__hint">The diff is open in the editor — you can also accept or reject it there.</div>` : ""}`;
            return `<div class="card__title">${isEdit ? "✎" : "▶"} ${esc(it.title)}</div>${body}${status}`;
        }
        case "done": {
            const cost = typeof it.costUsd === "number" ? (it.byok ? `${money(it.costUsd)} on your key` : money(it.costUsd)) : "";
            const meta = [it.stopped ? "stopped" : "", it.model, it.tokens ? `${it.tokens >= 1000 ? `${(it.tokens / 1000).toFixed(1)}k` : it.tokens} tokens` : "", cost].filter(Boolean).join(" · ");
            const files = it.files.length
                ? `<div class="done__files">${it.files.map((f) => `<a class="fileref" data-review="${esc(f)}" data-turn="${it.turn}" title="See what changed">${esc(f)}</a>`).join("")}</div>`
                : "";
            const acts = [
                answerText(it.turn) ? `<button class="btn btn--ghost btn--small" data-copyanswer="${it.turn}">Copy answer</button>` : "",
                i === lastDone() && !state?.busy ? `<button class="btn btn--ghost btn--small" data-act="retry">↻ Ask again</button>` : "",
                it.files.length ? (it.undone ? `<span class="done__undone">Changes undone</span>` : `<button class="btn btn--ghost btn--small" data-undo="${it.turn}">↶ Undo these changes</button>`) : "",
            ].filter(Boolean).join("");
            return `<div class="done__meta">${esc(meta)}</div>${files}${acts ? `<div class="done__acts">${acts}</div>` : ""}`;
        }
        case "error": {
            const btn = it.action === "billing" ? `<button class="btn btn--primary btn--small" data-act="billing">Plan &amp; credit</button>`
                : it.action === "setKey" ? `<button class="btn btn--primary btn--small" data-act="setKey">Set API key</button>` : "";
            return `<span class="error__icon">!</span><span class="error__text">${esc(it.message)}</span>${btn}`;
        }
        case "notice":
            return md(it.text);
    }
}

function render(i: number) {
    const it = items[i];
    let node = nodes[i];
    if (!node) {
        node = document.createElement("div");
        nodes[i] = node;
        log.appendChild(node);
    }
    const streaming = it.k === "bot" && !!state?.busy && i === items.length - 1;
    node.className = `item item--${it.k}${it.k === "approval" || it.k === "plan" ? " card" : ""}${it.k === "approval" && !it.answer ? " card--waiting" : ""}${streaming ? " item--streaming" : ""}`;
    // The answer's first part gets the gluon and its name.
    const first = it.k !== "user" && it.k !== "notice" && it.k !== "error" && items[i - 1]?.k === "user";
    node.innerHTML = (first ? `<div class="who">${gluon(18, `who${i}`)}<span>Gluon</span></div>` : "") + itemHtml(it, i);
}

function renderAll() {
    log.innerHTML = "";
    nodes.length = 0;
    if (!items.length) {
        log.innerHTML = `<div class="empty">
          <div class="empty__gluon">${gluon(112, "hero", { flow: true })}</div>
          <h2>Ready when you are</h2>
          <p>Ask about your project or describe a change. Edits open as diffs you accept, and commands ask first. Type <b>/</b> for commands, <b>@</b> to add a file.</p>
          <div class="suggest">
            <button data-suggest="Give me a quick tour of this project: what it does and how it's organised."><span class="suggest__icon">🧭</span><span><b>Tour this project</b><small>What it does and how it's laid out</small></span></button>
            <button data-suggest="Look at the file I have open and point out bugs or risky code."><span class="suggest__icon">🔍</span><span><b>Review the open file</b><small>Bugs, edge cases, risky code</small></span></button>
            <button data-suggest="Run the tests and fix whatever fails."><span class="suggest__icon">🧪</span><span><b>Run the tests</b><small>…and fix whatever fails</small></span></button>
            <button data-suggest="Look at my uncommitted changes (git diff) and review them: bugs, missing tests, anything risky."><span class="suggest__icon">📝</span><span><b>Review my changes</b><small>What git diff shows, before you commit</small></span></button>
          </div>
          <button class="btn btn--ghost btn--small empty__history" data-act="history">Past chats</button></div>`;
        return;
    }
    items.forEach((_, i) => render(i));
}

let pending: Set<number> = new Set();
let frame = 0;
const update = (i: number) => {
    pending.add(i);
    if (frame) return;
    frame = requestAnimationFrame(() => {
        frame = 0;
        const wasEmpty = !nodes.length;
        if (wasEmpty) log.innerHTML = "";
        const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
        for (const j of [...pending].sort((a, b) => a - b)) if (items[j]) render(j);
        pending = new Set();
        if (stick) log.scrollTop = log.scrollHeight;
        updateThinking();
        save();
    });
};
const push = (it: Item) => {
    items.push(it);
    // The part before stops "typing".
    if (items.length > 1 && items[items.length - 2].k === "bot") update(items.length - 2);
    // "Ask again" moves to the newest answer.
    if (it.k === "done") { const prev = lastIndex((x, j) => x.k === "done" && j < items.length - 1); if (prev >= 0) update(prev); }
    update(items.length - 1);
};

// "Thinking…" while it works, except while text streams in or a question waits.
function updateThinking() {
    const last = items[items.length - 1];
    const waiting = last?.k === "approval" && !last.answer;
    thinking.hidden = !state?.busy || waiting || (last?.k === "bot" && last.md.length > 0);
}
const lastIndex = (pred: (it: Item, i: number) => boolean) => { for (let i = items.length - 1; i >= 0; i--) if (pred(items[i], i)) return i; return -1; };

function renderState(wasBusy: boolean) {
    if (!state) return;
    // Picker
    const groups = new Map<string, Target[]>();
    for (const t of state.targets) groups.set(t.group, [...(groups.get(t.group) ?? []), t]);
    targetSel.innerHTML = [...groups].map(([g, ts]) => {
        const opts = ts.map((t) => `<option value="${esc(t.id)}"${t.id === state!.target ? " selected" : ""}>${esc(t.id === "default" && t.detail ? `Default · ${t.detail}` : t.label)}</option>`).join("");
        return g ? `<optgroup label="${esc(g)}">${opts}</optgroup>` : opts;
    }).join("");
    targetSel.disabled = state.busy;
    document.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((b) => b.classList.toggle("on", b.dataset.mode === state!.mode));
    folderBtn.hidden = !state.hasFolder || state.folders < 2;
    folderBtn.textContent = state.folder;
    folderBtn.title = "The folder Gluon works on — click to change";
    // Send / stop
    go.classList.toggle("go--stop", state.busy);
    go.title = state.busy ? "Stop (Esc)" : "Send (Enter)";
    go.innerHTML = state.busy ? STOP_ICON : SEND_ICON;
    hint.textContent = state.busy ? "esc stop · ⏎ queue the next message" : "⏎ send · ⇧⏎ new line";
    updateThinking();
    if (items.length && items[items.length - 1].k === "bot") update(items.length - 1);
    if (wasBusy !== state.busy) { const d = lastDone(); if (d >= 0) update(d); }
    // The queued message goes once the answer ends.
    if (wasBusy && !state.busy && queued) {
        const q = queued;
        queued = null;
        renderQueued();
        send({ type: "send", text: q.text, useActive, images: q.images });
    }
    // Banners
    banner.innerHTML = !state.hasFolder
        ? `<div class="banner"><b>Open a folder</b><span>Gluon Code works on the project in it.</span><button class="btn btn--primary" data-act="openFolder">Open folder</button></div>`
        : !state.hasKey
            ? `<div class="banner"><b>Connect to Gluon</b><span>Paste an sk-gluon-… key from Gluon → Developer API. Server: ${esc(state.baseUrl)}</span><button class="btn btn--primary" data-act="setKey">Set API key</button></div>`
            : !state.trusted
                ? `<div class="banner banner--warn"><b>Read-only</b><span>This folder isn't trusted, so Gluon can read code but not edit files or run commands.</span><button class="btn" data-act="trust">Trust folder</button></div>`
                : state.mode === "auto"
                    ? `<div class="banner banner--warn banner--slim"><span><b>Auto mode:</b> edits and commands run without asking. Deny rules still apply.</span></div>`
                    : "";
}

function renderChips() {
    chipsEl.innerHTML = chips.map((c) => `<span class="chip${c.auto ? " chip--auto" : ""}" title="${esc(c.title)}">${c.auto ? "◉ " : ""}${esc(c.label)}<button data-detach="${esc(c.id)}" aria-label="Remove">×</button></span>`).join("");
    chipsEl.style.display = chips.length ? "" : "none";
}

function renderImages() {
    imagesEl.innerHTML = images.map((img, i) => `<span class="thumb" title="${esc(img.name)}"><img src="data:${img.mediaType};base64,${img.data}" alt="${esc(img.name)}"><button data-unimage="${i}" aria-label="Remove">×</button></span>`).join("");
    imagesEl.style.display = images.length ? "" : "none";
    save();
}

function renderQueued() {
    queuedEl.hidden = !queued;
    if (queued) queuedEl.innerHTML = `<span class="queued__label">Next</span><span class="queued__text">${esc(queued.text)}</span><button data-act="unqueue" aria-label="Don't send">×</button>`;
}

function renderHistory(chats: ChatSummary[], current?: string) {
    historyEl.hidden = false;
    historyEl.innerHTML = `<div class="history__head"><b>Past chats</b><span>${esc(state?.folder ?? "")}</span><button class="iconbtn" data-act="closeHistory" aria-label="Close">×</button></div>
      ${chats.length ? `<div class="history__list">${chats.map((c) => `
        <div class="history__row${c.id === current ? " is_current" : ""}">
          <button class="history__open" data-chat="${esc(c.id)}"><span class="history__title">${esc(c.title)}</span><small>${esc(ago(c.at))} · ${esc(c.targetLabel)}</small></button>
          <button class="iconbtn history__del" data-delchat="${esc(c.id)}" title="Delete" aria-label="Delete">
            <svg viewBox="0 0 16 16" width="13" height="13"><path fill="currentColor" d="M6 2h4a1 1 0 0 1 1 1v1h3v1.5h-1l-.7 8.1A1.5 1.5 0 0 1 10.8 15H5.2a1.5 1.5 0 0 1-1.5-1.4L3 5.5H2V4h3V3a1 1 0 0 1 1-1zm.5 2h3v-.5h-3zM4.5 5.5l.7 8h5.6l.7-8z"/></svg>
          </button>
        </div>`).join("")}</div>` : `<p class="history__empty">No chats in this project yet. They show up here after the first answer.</p>`}`;
}
const closeHistory = () => { historyEl.hidden = true; historyEl.innerHTML = ""; };

// Running commands show their time; redrawn every second while any runs.
let ticker = 0;
function startTicker() {
    if (ticker) return;
    ticker = window.setInterval(() => {
        let any = false;
        items.forEach((it, i) => { if (it.k === "command" && it.running) { any = true; update(i); } });
        if (!any) { clearInterval(ticker); ticker = 0; }
    }, 1000);
}

// Background processes (dev servers, docker compose up…): a bar above the box.
function renderProcs() {
    procsEl.hidden = !procs.length;
    procsEl.innerHTML = procs.map((p) => `<div class="proc${p.running ? "" : " proc--ended"}" title="${esc(p.command)}">
        <span class="proc__dot"></span><span class="proc__id">${esc(p.id)}</span><span class="proc__name">${esc(p.name)}</span>
        ${p.running ? "" : `<span class="proc__exit">exit ${p.exitCode ?? "?"}</span>`}
        <button class="proc__btn" data-showproc="${esc(p.id)}" title="Show its output in the terminal">Output</button>
        ${p.running ? `<button class="proc__btn proc__btn--stop" data-stopproc="${esc(p.id)}" title="Stop it">Stop</button>` : ""}
      </div>`).join("");
}

// ── messages from the extension ────────────────────────────────────────
window.addEventListener("message", (ev: MessageEvent<ToView>) => {
    const m = ev.data;
    switch (m.type) {
        case "state": { const was = !!state?.busy; state = m.state; renderState(was); break; }
        case "context": chips = m.chips; useActive = chips.some((c) => c.auto); renderChips(); break;
        case "user": closeHistory(); push({ k: "user", text: m.text, chips: m.chips, turn: m.turn }); break;
        case "text": {
            const last = items[items.length - 1];
            if (last?.k === "bot" && last.turn === m.turn) { last.md += m.delta; update(items.length - 1); }
            else push({ k: "bot", md: m.delta, turn: m.turn });
            break;
        }
        case "activity": push({ k: "activity", line: m.line, turn: m.turn }); break;
        case "commandStart": push({ k: "command", id: m.id, command: m.command, exitCode: null, output: "", turn: m.turn, running: true, started: Date.now() }); startTicker(); break;
        case "commandOutput": {
            const i = lastIndex((it) => it.k === "command" && it.id === m.id);
            if (i < 0) break;
            const it = items[i] as Extract<Item, { k: "command" }>;
            it.output = (it.output + m.chunk).slice(-6000);
            update(i);
            break;
        }
        case "command": {
            const i = m.id ? lastIndex((it) => it.k === "command" && it.id === m.id) : -1;
            if (i >= 0) {
                const it = items[i] as Extract<Item, { k: "command" }>;
                Object.assign(it, { running: false, exitCode: m.exitCode, output: m.output, timedOut: m.timedOut, ms: it.started ? Date.now() - it.started : undefined });
                update(i);
            } else push({ k: "command", command: m.command, exitCode: m.exitCode, output: m.output, turn: m.turn, timedOut: m.timedOut });
            break;
        }
        case "processes": procs = m.list; renderProcs(); break;
        case "plan": {
            const i = lastIndex((it) => it.k === "plan" && it.turn === m.turn);
            if (i >= 0) { (items[i] as Extract<Item, { k: "plan" }>).steps = m.steps; update(i); }
            else push({ k: "plan", steps: m.steps, turn: m.turn });
            break;
        }
        case "approval": push({ k: "approval", id: m.id, kind: m.kind, title: m.title, detail: m.detail, canAlways: m.canAlways, turn: m.turn }); break;
        case "approvalDone": {
            const i = lastIndex((it) => it.k === "approval" && it.id === m.id);
            if (i >= 0) { (items[i] as Extract<Item, { k: "approval" }>).answer = m.answer; update(i); }
            break;
        }
        case "done": push({ k: "done", turn: m.turn, model: m.model, tokens: m.tokens, costUsd: m.costUsd, byok: m.byok, files: m.files, stopped: m.stopped }); break;
        case "error": push({ k: "error", message: m.message, action: m.action }); break;
        case "notice": push({ k: "notice", text: m.text }); break;
        case "undone": {
            const i = lastIndex((it) => it.k === "done" && it.turn === m.turn);
            if (i >= 0) { (items[i] as Extract<Item, { k: "done" }>).undone = true; update(i); }
            push({ k: "notice", text: `Undid the changes to ${m.count} file${m.count === 1 ? "" : "s"}.` });
            break;
        }
        case "clear": items = []; queued = null; renderQueued(); closeHistory(); renderAll(); save(); break;
        case "load": {
            closeHistory();
            items = [];
            let turn = 1;
            for (const msg of m.messages) {
                if (msg.role === "user") items.push({ k: "user", text: msg.text, chips: [], turn: ++turn });
                else items.push({ k: "bot", md: msg.text, turn });
            }
            items.push({ k: "notice", text: `Continuing **${m.title}** — your next message carries on from here.` });
            renderAll();
            log.scrollTop = log.scrollHeight;
            save();
            break;
        }
        case "history": renderHistory(m.chats, m.current); break;
        case "image": addImage(m.image); break;
        case "prefill":
            input.value = m.text;
            autosize();
            if (m.send) submit();
            else input.focus();
            break;
    }
});

// ── input ──────────────────────────────────────────────────────────────
function autosize() {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
}

const MAX_IMAGES = 5;
function addImage(img: ImageAttachment) {
    if (images.length >= MAX_IMAGES) { push({ k: "notice", text: `At most ${MAX_IMAGES} images a message.` }); return; }
    images.push(img);
    renderImages();
}

// Pasted or dropped image files → attachments.
function readImages(files: Iterable<File>) {
    for (const f of files) {
        if (!/^image\/(png|jpeg|gif|webp)$/.test(f.type)) continue;
        if (f.size > 5_000_000) { push({ k: "notice", text: `${f.name || "The image"} is over 5 MB.` }); continue; }
        const reader = new FileReader();
        reader.onload = () => {
            const url = String(reader.result);
            addImage({ name: f.name || "pasted image", mediaType: f.type as ImageAttachment["mediaType"], data: url.slice(url.indexOf(",") + 1) });
        };
        reader.readAsDataURL(f);
    }
}

// A slash command typed in the box: true when it was one.
function runSlash(text: string): boolean {
    if (!text.startsWith("/")) return false;
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = rest.join(" ").toLowerCase();
    switch (cmd.toLowerCase()) {
        case "/new": case "/clear": send({ type: "newChat" }); return true;
        case "/history": send({ type: "history" }); return true;
        case "/retry": send({ type: "retry" }); return true;
        case "/export": send({ type: "export" }); return true;
        case "/rules": case "/permissions": send({ type: "permissions" }); return true;
        case "/credit": case "/billing": send({ type: "billing" }); return true;
        case "/add": case "/attach": send({ type: "attach" }); return true;
        case "/help": push({ k: "notice", text: HELP }); return true;
        case "/model": case "/models":
            targetSel.focus();
            try { (targetSel as HTMLSelectElement & { showPicker?: () => void }).showPicker?.(); } catch { /* focus is enough */ }
            return true;
        case "/mode":
            if (arg === "ask" || arg === "edits" || arg === "auto") send({ type: "setMode", mode: arg });
            else push({ k: "notice", text: "Use `/mode ask`, `/mode edits` or `/mode auto`." });
            return true;
        case "/auto": send({ type: "setMode", mode: "auto" }); return true;
    }
    // "/usr/bin/…" or other text that only starts with a slash: a normal message.
    if (/^\/[a-z]+$/i.test(cmd)) { push({ k: "notice", text: `Unknown command \`${cmd}\` — \`/help\` lists them.` }); return true; }
    return false;
}

function submit() {
    const text = input.value.trim();
    if (!text && !images.length) { if (state?.busy) send({ type: "stop" }); return; }
    hideSlash();
    if (runSlash(text)) { input.value = ""; autosize(); save(); return; }
    if (state?.busy) {
        // Waits for the answer to end (one message at a time).
        queued = { text: text || "(see the image)", images };
        renderQueued();
    } else {
        send({ type: "send", text: text || "(see the image)", useActive, images });
    }
    input.value = "";
    images = [];
    renderImages();
    autosize();
    save();
}

// The slash menu while a command is typed.
let slashIndex = 0;
const slashMatches = () => {
    const t = input.value;
    if (!t.startsWith("/") || /\s/.test(t)) return [];
    return SLASH.filter((s) => s.cmd.startsWith(t.toLowerCase()));
};
function showSlash() {
    const list = slashMatches();
    if (!list.length) { hideSlash(); return; }
    slashIndex = Math.min(slashIndex, list.length - 1);
    slashEl.hidden = false;
    slashEl.innerHTML = list.map((s, i) => `<button class="slash__item${i === slashIndex ? " on" : ""}" data-slash="${s.cmd}"><b>${s.cmd}</b>${s.args ? ` <i>${esc(s.args)}</i>` : ""}<span>${esc(s.help)}</span></button>`).join("");
}
function hideSlash() { slashEl.hidden = true; slashIndex = 0; }
function pickSlash(cmd: string) {
    const takesArgs = SLASH.find((s) => s.cmd === cmd)?.args;
    input.value = takesArgs ? `${cmd} ` : cmd;
    hideSlash();
    if (!takesArgs) submit();
    else input.focus();
}

input.addEventListener("input", (e) => {
    autosize();
    save();
    showSlash();
    // "@" at the start of a word: pick files.
    const ie = e as InputEvent;
    if (ie.data === "@") {
        const pos = input.selectionStart ?? input.value.length;
        const before = input.value.slice(0, pos - 1);
        if (!before || /\s$/.test(before)) {
            input.value = before + input.value.slice(pos);
            input.setSelectionRange(before.length, before.length);
            send({ type: "pickFile" });
        }
    }
});
input.addEventListener("keydown", (e) => {
    if (!slashEl.hidden) {
        const list = slashMatches();
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); slashIndex = (slashIndex + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length; showSlash(); return; }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && list[slashIndex] && input.value.trim() !== list[slashIndex].cmd) { e.preventDefault(); pickSlash(list[slashIndex].cmd); return; }
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); hideSlash(); return; }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    // Up on an empty box: the last message back, to edit and send again.
    if (e.key === "ArrowUp" && !input.value) {
        const u = lastIndex((it) => it.k === "user");
        if (u >= 0) { e.preventDefault(); input.value = (items[u] as Extract<Item, { k: "user" }>).text; autosize(); }
    }
});
input.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
    if (files.length) { e.preventDefault(); readImages(files); }
});
box.addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); box.classList.add("box--drop"); } });
box.addEventListener("dragleave", () => box.classList.remove("box--drop"));
box.addEventListener("drop", (e) => {
    box.classList.remove("box--drop");
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.some((f) => f.type.startsWith("image/"))) { e.preventDefault(); readImages(files); }
});
document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!historyEl.hidden) { closeHistory(); return; }
    if (state?.busy && slashEl.hidden) send({ type: "stop" });
});
go.addEventListener("click", () => { if (state?.busy && !input.value.trim() && !images.length) send({ type: "stop" }); else submit(); });
targetSel.addEventListener("change", () => send({ type: "setTarget", id: targetSel.value }));
folderBtn.addEventListener("click", () => send({ type: "chooseFolder" }));
document.getElementById("attach")!.addEventListener("click", () => send({ type: "attach" }));

const flash = (el: HTMLElement, text: string) => {
    const old = el.textContent;
    el.textContent = text;
    setTimeout(() => { el.textContent = old; }, 1200);
};

document.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("button, a");
    if (!el) return;
    const d = el.dataset;
    if (d.mode) send({ type: "setMode", mode: d.mode as Mode });
    else if (d.answer) {
        const card = el.closest(".item");
        const i = card ? nodes.indexOf(card as HTMLElement) : -1;
        const it = items[i];
        if (it?.k === "approval") send({ type: "answer", id: it.id, answer: d.answer as "yes" | "no" | "always" });
    } else if (d.detach) send({ type: "detach", id: d.detach });
    else if (d.unimage !== undefined) { images.splice(Number(d.unimage), 1); renderImages(); }
    else if (d.undo) send({ type: "undo", turn: Number(d.undo) });
    else if (d.review) send({ type: "reviewFile", turn: Number(d.turn), path: d.review });
    else if (d.file) {
        const [p, line] = d.file.split(/:(\d+)$/);
        send({ type: "openFile", path: p, line: line ? Number(line) : undefined });
    } else if (d.copy !== undefined) {
        const code = el.closest(".code")?.querySelector("code")?.textContent ?? "";
        void navigator.clipboard.writeText(code).then(() => flash(el, "Copied"));
    } else if (d.insert !== undefined) {
        send({ type: "insert", code: el.closest(".code")?.querySelector("code")?.textContent ?? "" });
        flash(el, "Inserted");
    } else if (d.copyanswer) {
        void navigator.clipboard.writeText(answerText(Number(d.copyanswer))).then(() => flash(el, "Copied"));
    } else if (d.slash) pickSlash(d.slash);
    else if (d.chat) send({ type: "openChat", id: d.chat });
    else if (d.stopproc) send({ type: "stopProcess", id: d.stopproc });
    else if (d.showproc) send({ type: "showProcess", id: d.showproc });
    else if (d.delchat) send({ type: "deleteChat", id: d.delchat });
    else if (d.suggest) { input.value = d.suggest; submit(); }
    else if (d.act === "setKey") send({ type: "setKey" });
    else if (d.act === "trust") send({ type: "trust" });
    else if (d.act === "openFolder") send({ type: "openFolder" });
    else if (d.act === "billing") send({ type: "billing" });
    else if (d.act === "retry") send({ type: "retry" });
    else if (d.act === "history") send({ type: "history" });
    else if (d.act === "closeHistory") closeHistory();
    else if (d.act === "unqueue") { queued = null; renderQueued(); }
    else if (el.tagName === "A") {
        e.preventDefault();
        const href = el.getAttribute("href");
        if (href) send({ type: "openLink", href });
    }
});

renderAll();
renderImages();
autosize();
log.scrollTop = log.scrollHeight;
send({ type: "ready" });
