// Runs in the page (injected when the user asks): reads the page's main text
// as numbered blocks, and draws highlights with the CSS Custom Highlight API,
// which colours text without changing the page's HTML.
import type { Block, HighlightRequest, HighlightResult, PageText, ToContent } from "./protocol";

declare global {
    interface Window { __gluon?: boolean }
}

const MAX_CHARS = 40_000;
const BLOCK_SELECTOR = "h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,td,th,dt,dd,figcaption,summary,caption,label";
const SKIP = "script,style,noscript,template,svg,canvas,nav,footer,aside,form,button,select,textarea,input,[aria-hidden='true'],[hidden],.cookie,#cookie-banner";

if (!window.__gluon) {
    window.__gluon = true;

    let blocks: Element[] = [];
    const ranges = new Map<string, { range: Range; category: number }>();
    const STYLE_ID = "gluon-highlight-style";

    // ── reading ─────────────────────────────────────────────────────
    const visible = (el: Element) => {
        const s = getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden") return false;
        return (el as HTMLElement).offsetParent !== null || s.position === "fixed";
    };
    const clean = (t: string) => t.replace(/\s+/g, " ").trim();

    // The part of the page with the content: <article>/<main> when they hold most of the text.
    function contentRoot(): Element {
        const all = (document.body?.innerText ?? "").length || 1;
        for (const sel of ["article", "main", "[role=main]", "#content", ".content"]) {
            const el = document.querySelector(sel);
            if (el && (el as HTMLElement).innerText.length > all * 0.4) return el;
        }
        return document.body;
    }

    // Leaf-ish <div>s with their own text (sites that don't use <p>).
    const ownText = (el: Element) => [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? "").join("").trim().length;

    function extract(): PageText {
        const root = contentRoot();
        const picked = new Set<Element>();
        const out: Block[] = [];
        let chars = 0;
        let truncated = false;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
            acceptNode: (n) => ((n as Element).matches(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
        });
        blocks = [];
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const el = n as Element;
            const isBlock = el.matches(BLOCK_SELECTOR) || (el.tagName === "DIV" && ownText(el) > 40);
            if (!isBlock) continue;
            // Inside a block already taken (a <p> in an <li>).
            let p = el.parentElement;
            let nested = false;
            while (p && p !== root) { if (picked.has(p)) { nested = true; break; } p = p.parentElement; }
            if (nested || !visible(el)) continue;
            const text = clean((el as HTMLElement).innerText ?? el.textContent ?? "");
            if (text.length < 3) continue;
            picked.add(el);
            if (chars + text.length > MAX_CHARS) { truncated = true; break; }
            chars += text.length;
            blocks.push(el);
            out.push({ id: blocks.length - 1, tag: el.tagName.toLowerCase(), text });
        }
        // Pages without such elements: the whole text, in paragraphs.
        if (!out.length && document.body) {
            blocks.push(document.body);
            out.push({ id: 0, tag: "body", text: clean(document.body.innerText).slice(0, MAX_CHARS) });
        }
        return {
            title: document.title,
            url: location.href,
            lang: document.documentElement.lang || "",
            blocks: out,
            truncated,
            selection: clean(String(window.getSelection() ?? "")).slice(0, 4000),
        };
    }

    // ── finding a quote ─────────────────────────────────────────────
    // Text nodes of `el` as one normalised string, with a map back to the nodes.
    function textIndex(el: Element) {
        let flat = "";
        const map: { node: Text; offset: number }[] = [];
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
            acceptNode: (n) => (n.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
        });
        let lastSpace = true;
        for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
            const t = n.data;
            for (let i = 0; i < t.length; i++) {
                let c = t[i];
                if (/\s/.test(c)) {
                    if (lastSpace) continue;
                    c = " ";
                    lastSpace = true;
                } else lastSpace = false;
                // One character in, one out, so the map stays aligned.
                const nc = norm(c);
                flat += nc.length === 1 ? nc : c;
                map.push({ node: n, offset: i });
            }
        }
        return { flat, map };
    }

    // Quotes and dashes as plain characters, lower case.
    const norm = (s: string) => s.replace(/[\u2018\u2019\u201B\u2032]/g, "'").replace(/[\u201C\u201D\u201F\u2033]/g, '"').replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\u00A0/g, " ").toLowerCase();
    const normQuote = (q: string) => norm(q.replace(/\s+/g, " ").trim());

    function findIn(el: Element, quote: string): Range | null {
        const { flat, map } = textIndex(el);
        // A quote the model shortened with "…": match its first part.
        const parts = normQuote(quote).split(/\s*(?:\.\.\.|…)\s*/).filter((p) => p.length >= 4);
        for (const q of parts.length ? parts : [normQuote(quote)]) {
            let at = flat.indexOf(q);
            let len = q.length;
            if (at < 0 && q.length > 40) {
                // Long quotes that drift: anchor on the first 40 characters.
                at = flat.indexOf(q.slice(0, 40));
                len = Math.min(q.length, flat.length - at);
            }
            if (at < 0 || !map[at] || !map[at + len - 1]) continue;
            const range = document.createRange();
            range.setStart(map[at].node, map[at].offset);
            const end = map[at + len - 1];
            range.setEnd(end.node, end.offset + 1);
            return range;
        }
        return null;
    }

    // ── drawing ─────────────────────────────────────────────────────
    function ensureStyle(colors: string[]) {
        let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
        if (!style) {
            style = document.createElement("style");
            style.id = STYLE_ID;
            (document.head ?? document.documentElement).appendChild(style);
        }
        style.textContent = [
            ...colors.map((c, i) => `::highlight(gluon-${i}) { background-color: ${c}; color: inherit; }`),
            `::highlight(gluon-flash) { background-color: rgba(99, 102, 241, .55); color: inherit; }`,
        ].join("\n");
    }

    function redraw() {
        const byCat = new Map<number, Range[]>();
        for (const { range, category } of ranges.values()) byCat.set(category, [...(byCat.get(category) ?? []), range]);
        for (const key of [...CSS.highlights.keys()]) if (String(key).startsWith("gluon-") && key !== "gluon-flash") CSS.highlights.delete(key);
        for (const [cat, list] of byCat) CSS.highlights.set(`gluon-${cat}`, new Highlight(...list));
    }

    function highlight(req: HighlightRequest): HighlightResult {
        if (!("highlights" in CSS)) return { found: [], missing: req.items.map((i) => i.id), unsupported: true };
        ensureStyle(req.colors);
        const found: string[] = [];
        const missing: string[] = [];
        for (const item of req.items) {
            const first = blocks[item.block];
            let range = first ? findIn(first, item.quote) : null;
            // The model gave the wrong block: look in the others.
            if (!range) for (const el of blocks) { if (el !== first && (range = findIn(el, item.quote))) break; }
            if (range) { ranges.set(item.id, { range, category: item.category }); found.push(item.id); }
            else missing.push(item.id);
        }
        redraw();
        return { found, missing };
    }

    let flashTimer: number | undefined;
    function reveal(id: string) {
        const r = ranges.get(id);
        if (!r) return false;
        const box = r.range.getBoundingClientRect();
        window.scrollBy({ top: box.top - window.innerHeight / 3, behavior: "smooth" });
        CSS.highlights.set("gluon-flash", new Highlight(r.range));
        clearTimeout(flashTimer);
        flashTimer = window.setTimeout(() => CSS.highlights.delete("gluon-flash"), 1600);
        return true;
    }

    function clear() {
        ranges.clear();
        for (const key of [...CSS.highlights.keys()]) if (String(key).startsWith("gluon-")) CSS.highlights.delete(key);
    }

    chrome.runtime.onMessage.addListener((m: ToContent, _sender, reply) => {
        try {
            if (m.type === "extract") reply(extract());
            else if (m.type === "highlight") reply(highlight(m));
            else if (m.type === "reveal") reply(reveal(m.id));
            else if (m.type === "clear") { clear(); reply(true); }
            else if (m.type === "ping") reply(true);
        } catch (err) {
            reply({ error: String((err as Error)?.message ?? err) });
        }
        return false;
    });
}
