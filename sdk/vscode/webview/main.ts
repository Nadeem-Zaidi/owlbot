// The chat panel. Talks to the extension (src/chat.ts) with postMessage; keeps
// its transcript in the webview state so it survives the panel being hidden
// or VS Code reloading.
import { Marked, type Tokens } from "marked";
import hljs from "highlight.js/lib/common";
import type { ContextChip, FromView, Mode, PlanStep, Target, ToView, ViewState } from "../src/protocol";
import { owl } from "./owl";

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): any; setState(s: unknown): void };
const vscode = acquireVsCodeApi();
const send = (m: FromView) => vscode.postMessage(m);

// ── transcript ─────────────────────────────────────────────────────────
type Item =
    | { k: "user"; text: string; chips: string[]; turn: number }
    | { k: "bot"; md: string; turn: number }
    | { k: "activity"; line: string; turn: number }
    | { k: "command"; command: string; exitCode: number | null; output: string; turn: number }
    | { k: "plan"; steps: PlanStep[]; turn: number }
    | { k: "approval"; id: string; kind: "edit" | "command"; title: string; detail: string; canAlways: boolean; turn: number; answer?: string }
    | { k: "done"; turn: number; model: string; tokens: number | null; files: string[]; stopped?: boolean; undone?: boolean }
    | { k: "error"; message: string }
    | { k: "notice"; text: string };

const saved = vscode.getState() as { items?: Item[]; draft?: string } | undefined;
let items: Item[] = saved?.items ?? [];
// A question left open when the panel was closed can't be answered any more.
for (const it of items) if (it.k === "approval" && !it.answer) it.answer = "no";
let state: ViewState | null = null;
let chips: ContextChip[] = [];
let useActive = true;

let saveTimer: number | undefined;
const save = () => {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => vscode.setState({ items, draft: input.value }), 300);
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
            return `<div class="code"><div class="code__bar"><span>${esc(language || "text")}</span><button class="code__copy" data-copy>Copy</button></div><pre><code class="hljs">${body}</code></pre></div>`;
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

// ── layout ─────────────────────────────────────────────────────────────
const app = document.getElementById("app")!;
app.innerHTML = `
<header class="top">
  <div class="brand">${owl(26, "brand")}<span>Owl Bot</span></div>
  <div class="modes" role="radiogroup" aria-label="Mode">
    <button data-mode="ask" title="Every edit and command asks first">Ask</button>
    <button data-mode="edits" title="File edits run without asking, commands ask">Edits</button>
    <button data-mode="auto" title="Edits and commands run without asking (deny rules still apply)">Auto</button>
  </div>
</header>
<div id="banner"></div>
<main id="log" class="log"></main>
<div id="thinking" class="thinking" hidden>${owl(22, "think")}<span>Thinking</span><i></i><i></i><i></i></div>
<footer class="composer">
  <div id="chips" class="chips"></div>
  <div class="box">
    <textarea id="input" rows="1" placeholder="Ask Owl Bot, or describe a change…"></textarea>
    <div class="box__bar">
      <label class="picker" title="Model or agent">
        <svg viewBox="0 0 16 16" width="13" height="13"><path fill="currentColor" d="M8 1.5 9.6 5l3.9.4-2.9 2.6.8 3.8L8 9.9l-3.4 1.9.8-3.8L2.5 5.4 6.4 5z"/></svg>
        <select id="target"></select>
        <svg class="picker__chev" viewBox="0 0 16 16" width="11" height="11"><path fill="currentColor" d="M3.5 6 8 10.5 12.5 6z"/></svg>
      </label>
      <span class="hint">⏎ send · ⇧⏎ new line</span>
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
input.value = saved?.draft ?? "";

// ── rendering ──────────────────────────────────────────────────────────
const nodes: HTMLElement[] = [];
const thinking = document.getElementById("thinking")!;
const SEND_ICON = `<svg viewBox="0 0 16 16" width="15" height="15"><path fill="currentColor" d="M8 2.2c.3 0 .6.1.8.4l4.3 4.3a1.1 1.1 0 0 1-1.6 1.6L9.1 6.1V13a1.1 1.1 0 0 1-2.2 0V6.1L4.5 8.5a1.1 1.1 0 0 1-1.6-1.6l4.3-4.3c.2-.3.5-.4.8-.4z"/></svg>`;
const STOP_ICON = `<svg viewBox="0 0 16 16" width="12" height="12"><rect x="2" y="2" width="12" height="12" rx="3" fill="currentColor"/></svg>`;

function itemHtml(it: Item): string {
    switch (it.k) {
        case "user":
            return `${it.chips.length ? `<div class="user__chips">${it.chips.map((c) => `<span class="chip chip--sent">${esc(c)}</span>`).join("")}</div>` : ""}<div class="user__text">${esc(it.text)}</div>`;
        case "bot":
            return md(it.md);
        case "activity":
            return `<span class="dot"></span>${esc(it.line)}`;
        case "command": {
            const ok = it.exitCode === 0;
            return `<details${ok ? "" : " open"}><summary><span class="cmd__badge ${ok ? "ok" : "bad"}">${it.exitCode ?? "?"}</span><code>$ ${esc(it.command)}</code></summary><pre class="cmd__out">${esc(it.output || "(no output)")}</pre></details>`;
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
            const meta = [it.stopped ? "stopped" : "", it.model, it.tokens ? `${it.tokens >= 1000 ? `${(it.tokens / 1000).toFixed(1)}k` : it.tokens} tokens` : ""].filter(Boolean).join(" · ");
            const files = it.files.length
                ? `<div class="done__files">${it.files.map((f) => `<a class="fileref" data-file="${esc(f)}">${esc(f)}</a>`).join("")}</div>
                   ${it.undone ? `<span class="done__undone">Changes undone</span>` : `<button class="btn btn--ghost btn--small" data-undo="${it.turn}">↶ Undo these changes</button>`}`
                : "";
            return `<div class="done__meta">${esc(meta)}</div>${files}`;
        }
        case "error":
            return `<span class="error__icon">!</span>${esc(it.message)}`;
        case "notice":
            return esc(it.text);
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
    // The answer's first part gets the owl and its name.
    const first = it.k !== "user" && it.k !== "notice" && it.k !== "error" && items[i - 1]?.k === "user";
    node.innerHTML = (first ? `<div class="who">${owl(18, `who${i}`)}<span>Owl Bot</span></div>` : "") + itemHtml(it);
}

function renderAll() {
    log.innerHTML = "";
    nodes.length = 0;
    if (!items.length) {
        log.innerHTML = `<div class="empty">
          <div class="empty__owl">${owl(112, "hero", { blink: true })}</div>
          <h2>Hoo's ready to code?</h2>
          <p>Ask about your project or describe a change. Edits open as diffs you accept, and commands ask first.</p>
          <div class="suggest">
            <button data-suggest="Give me a quick tour of this project: what it does and how it's organised."><span class="suggest__icon">🧭</span><span><b>Tour this project</b><small>What it does and how it's laid out</small></span></button>
            <button data-suggest="Look at the file I have open and point out bugs or risky code."><span class="suggest__icon">🔍</span><span><b>Review the open file</b><small>Bugs, edge cases, risky code</small></span></button>
            <button data-suggest="Run the tests and fix whatever fails."><span class="suggest__icon">🧪</span><span><b>Run the tests</b><small>…and fix whatever fails</small></span></button>
          </div></div>`;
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
        for (const j of [...pending].sort((a, b) => a - b)) render(j);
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
    update(items.length - 1);
};

// "Thinking…" while it works, except while text streams in or a question waits.
function updateThinking() {
    const last = items[items.length - 1];
    const waiting = last?.k === "approval" && !last.answer;
    thinking.hidden = !state?.busy || waiting || (last?.k === "bot" && last.md.length > 0);
}
const lastIndex = (pred: (it: Item) => boolean) => { for (let i = items.length - 1; i >= 0; i--) if (pred(items[i])) return i; return -1; };

function renderState() {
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
    // Send / stop
    go.classList.toggle("go--stop", state.busy);
    go.title = state.busy ? "Stop" : "Send (Enter)";
    go.innerHTML = state.busy ? STOP_ICON : SEND_ICON;
    updateThinking();
    if (items.length && items[items.length - 1].k === "bot") update(items.length - 1);
    // Banners
    banner.innerHTML = !state.hasFolder
        ? `<div class="banner"><b>Open a folder</b><span>Owl Bot Code works on the project in it.</span><button class="btn btn--primary" data-act="openFolder">Open folder</button></div>`
        : !state.hasKey
            ? `<div class="banner"><b>Connect to Owl Bot</b><span>Paste an sk-owl-… key from Owl Bot → Developer API. Server: ${esc(state.baseUrl)}</span><button class="btn btn--primary" data-act="setKey">Set API key</button></div>`
            : !state.trusted
                ? `<div class="banner banner--warn"><b>Read-only</b><span>This folder isn't trusted, so Owl Bot can read code but not edit files or run commands.</span><button class="btn" data-act="trust">Trust folder</button></div>`
                : state.mode === "auto"
                    ? `<div class="banner banner--warn banner--slim"><span><b>Auto mode:</b> edits and commands run without asking. Deny rules still apply.</span></div>`
                    : "";
}

function renderChips() {
    chipsEl.innerHTML = chips.map((c) => `<span class="chip${c.auto ? " chip--auto" : ""}" title="${esc(c.title)}">${c.auto ? "◉ " : ""}${esc(c.label)}<button data-detach="${esc(c.id)}" aria-label="Remove">×</button></span>`).join("");
    chipsEl.style.display = chips.length ? "" : "none";
}

// ── messages from the extension ────────────────────────────────────────
window.addEventListener("message", (ev: MessageEvent<ToView>) => {
    const m = ev.data;
    switch (m.type) {
        case "state": state = m.state; renderState(); break;
        case "context": chips = m.chips; useActive = chips.some((c) => c.auto); renderChips(); break;
        case "user": push({ k: "user", text: m.text, chips: m.chips, turn: m.turn }); break;
        case "text": {
            const last = items[items.length - 1];
            if (last?.k === "bot" && last.turn === m.turn) { last.md += m.delta; update(items.length - 1); }
            else push({ k: "bot", md: m.delta, turn: m.turn });
            break;
        }
        case "activity": push({ k: "activity", line: m.line, turn: m.turn }); break;
        case "command": push({ k: "command", command: m.command, exitCode: m.exitCode, output: m.output, turn: m.turn }); break;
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
        case "done": push({ k: "done", turn: m.turn, model: m.model, tokens: m.tokens, files: m.files, stopped: m.stopped }); break;
        case "error": push({ k: "error", message: m.message }); break;
        case "notice": push({ k: "notice", text: m.text }); break;
        case "undone": {
            const i = lastIndex((it) => it.k === "done" && it.turn === m.turn);
            if (i >= 0) { (items[i] as Extract<Item, { k: "done" }>).undone = true; update(i); }
            push({ k: "notice", text: `Undid the changes to ${m.count} file${m.count === 1 ? "" : "s"}.` });
            break;
        }
        case "clear": items = []; renderAll(); save(); break;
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

function submit() {
    if (state?.busy) { send({ type: "stop" }); return; }
    const text = input.value.trim();
    if (!text) return;
    send({ type: "send", text, useActive });
    input.value = "";
    autosize();
    save();
}

input.addEventListener("input", () => { autosize(); save(); });
input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
});
go.addEventListener("click", submit);
targetSel.addEventListener("change", () => send({ type: "setTarget", id: targetSel.value }));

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
    else if (d.undo) send({ type: "undo", turn: Number(d.undo) });
    else if (d.file) {
        const [p, line] = d.file.split(/:(\d+)$/);
        send({ type: "openFile", path: p, line: line ? Number(line) : undefined });
    } else if (d.copy !== undefined) {
        const code = el.closest(".code")?.querySelector("code")?.textContent ?? "";
        void navigator.clipboard.writeText(code).then(() => { el.textContent = "Copied"; setTimeout(() => { el.textContent = "Copy"; }, 1200); });
    } else if (d.suggest) { input.value = d.suggest; submit(); }
    else if (d.act === "setKey") send({ type: "setKey" });
    else if (d.act === "trust") send({ type: "trust" });
    else if (d.act === "openFolder") send({ type: "openFolder" });
    else if (el.tagName === "A") {
        e.preventDefault();
        const href = el.getAttribute("href");
        if (href) send({ type: "openLink", href });
    }
});

renderAll();
autosize();
log.scrollTop = log.scrollHeight;
send({ type: "ready" });
