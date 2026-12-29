import type { RouteTier } from "./auto_routes";

// What a message needs. Decided by free rules where they're sure, otherwise
// by one tiny call to a cheap model, then adjusted by facts about the
// message (attachments, length, tools) and the user's explicit intent.
//
// Design notes (from the routing literature):
// - Benchmarks (RouterBench, LLMRouterBench) find complex learned routers
//   rarely beat simple ones; what matters is a good difficulty estimate.
//   So: a few clear signals, kept readable and testable.
// - Route by task as well as difficulty (Arch-Router's domain/action
//   policies): a coding question can go to the best coding model.
// - Use explicit intent and tool needs (GPT-5's router: conversation type,
//   complexity, tool needs, explicit intent).
// - The difficulty threshold is a dial (Hybrid LLM): economy … quality.
// - Misrouting a hard question to a weak model costs more than the reverse,
//   so uncertainty rounds up.
export const TASKS = ["chat", "writing", "coding", "math", "analysis", "translation", "image", "other"] as const;
export type Task = (typeof TASKS)[number];
export type Difficulty = 1 | 2 | 3 | 4 | 5;
export type Intent = "deep" | "quick" | null;

export type Signals = {
    difficulty: Difficulty;
    task: Task;
    web: boolean;          // needs recent / live information → research route
    image: boolean;        // asks for a picture to be made → image tool
    confidence: number;    // the classifier's own confidence, 0–1 (rules: 1)
    by: "rule" | "model" | "fallback";
    reason: string;
};

// hasImage: a picture or PDF the model must look at itself (not every model can).
export type MessageFacts = { text: string; hasImage: boolean; hasFile: boolean };

// The user's text and whether a picture or file came with it.
export function factsOf(input: any): MessageFacts {
    const parts = Array.isArray(input?.content) ? input.content : typeof input?.content === "string" ? [{ type: "input_text", text: input.content }] : [];
    let text = "";
    let hasImage = false;
    let hasFile = false;
    for (const p of parts) {
        const type = String(p?.type ?? "");
        if (typeof p?.text === "string" && /text/.test(type)) text += (text ? "\n" : "") + p.text;
        if (/image/.test(type)) hasImage = true;
        else if (/file|document/.test(type)) {
            hasFile = true;
            // PDFs and pictures sent as files are read by the model itself, so they need one that sees.
            const name = String(p?.fileExtension ?? p?.fileName ?? "").toLowerCase();
            if (/(pdf|png|jpe?g|gif|webp)$/.test(name)) hasImage = true;
        }
    }
    return { text: text.trim(), hasImage, hasFile };
}

// ── rules ───────────────────────────────────────────────────────────
const GREETING = /^(hi+|hello|hey|hiya|yo|thanks?( a lot| so much)?( you)?|thank u|thx|ty|ok(ay)?|cool|nice|great|perfect|got it|good (morning|afternoon|evening|night)|bye|goodbye|gm|gn|namaste|salam)[\s!.?🙂😊👍🙏]*$/i;
const MAKE_IMAGE = /\b(generate|create|make|draw|design|paint|render|sketch|produce|illustrate)\b[^.?!\n]{0,60}\b(image|picture|pic|photo|illustration|logo|drawing|artwork|poster|icon|wallpaper|banner|thumbnail|sticker|portrait|cartoon)s?\b/i;
const DRAW_START = /^(please\s+|can you\s+|could you\s+)?(draw|paint|sketch|illustrate)\b/i;
// Asking about images, not for one: "describe this image", "what does the picture show".
const ABOUT_IMAGE = /\b(describe|explain|analy[sz]e|caption|read|what('?s| is| does)( in)?)\b[^.?!\n]{0,30}\b(this|the|my|attached)\s+(image|picture|photo|screenshot)/i;
const SEARCH_WEB = /\b(search (the )?(web|internet|online)|google (it|this|for)|look (it |this |that )?up( online)?|browse the web|find (online|on the web)|check online)\b/i;
// Live information: a time word plus a topic that changes, asked as a question.
const LIVE_TIME = /\b(today'?s?|tonight|right now|currently|current|latest|this (week|month|year)|recent(ly)?|breaking|live|so far|as of now|yesterday)\b/i;
const LIVE_TOPIC = /\b(news|headlines?|price|prices|stock|shares?|exchange rate|rate of|weather|forecast|score|scores|match|election|poll|results?|released?|launch(ed)?|announced?|ceo|president|prime minister|version|trending)\b/i;
const QUESTION = /\?\s*$|^(what|who|when|where|which|how|is|are|did|does|has|have|will|tell me|any)\b/i;
// The user says how much thought they want (GPT-5's "explicit intent").
const DEEP = /\b(think (hard|carefully|deeply|it through|step by step)|step[- ]by[- ]step|be (thorough|rigorous|careful|precise)|thoroughly|in (great |full )?(depth|detail)|deep[- ]?dive|detailed analysis|reason (it )?through|double[- ]check|carefully (analy[sz]e|review|check)|pros and cons of each|best possible)\b/i;
const QUICK = /\b(quick(ly)?|brief(ly)?|short answer|in (one|a) (line|sentence|word)|tl;?dr|just (tell|give) me|one[- ]liner|in short)\b/i;
const CODE = /```|\b(function|class|def|const|let|import|SELECT|stack ?trace|traceback|exception|error:|undefined is not|segfault)\b/;

export function intentOf(text: string): Intent {
    if (DEEP.test(text)) return "deep";
    if (QUICK.test(text)) return "quick";
    return null;
}

// Answers that need no model call. null: ask the classifier.
export function ruleFor(f: MessageFacts): Signals | null {
    const rule = (s: Omit<Signals, "by" | "confidence">): Signals => ({ ...s, confidence: 1, by: "rule" });
    if ((MAKE_IMAGE.test(f.text) || DRAW_START.test(f.text)) && !ABOUT_IMAGE.test(f.text)) {
        return rule({ difficulty: 3, task: "image", web: false, image: true, reason: "asks for an image" });
    }
    if (SEARCH_WEB.test(f.text)) return rule({ difficulty: 3, task: "analysis", web: true, image: false, reason: "asks to search the web" });
    if (!f.hasFile && f.text.length <= 300 && QUESTION.test(f.text) && LIVE_TIME.test(f.text) && LIVE_TOPIC.test(f.text)) {
        return rule({ difficulty: 3, task: "analysis", web: true, image: false, reason: "needs current information" });
    }
    if (!f.hasFile && !f.hasImage && f.text.length <= 40 && GREETING.test(f.text)) {
        return rule({ difficulty: 1, task: "chat", web: false, image: false, reason: "greeting" });
    }
    return null;
}

// The least difficulty a message gets, whatever the classifier says.
// `docsPack`: Word/Excel tools are on — tool calls need a reliable model.
export function floorFor(f: MessageFacts, opts: { docsPack?: boolean } = {}): { difficulty: Difficulty; why?: string } {
    if (f.hasFile) return { difficulty: 3, why: "a file is attached" };
    if (f.text.length > 6000) return { difficulty: 3, why: "long message" };
    if (f.text.length > 400 && CODE.test(f.text)) return { difficulty: 3, why: "code" };
    if (opts.docsPack) return { difficulty: 3, why: "creates a document" };
    return { difficulty: 1 };
}

// ── the classifier call ─────────────────────────────────────────────
export const CLASSIFIER_SYSTEM = `You route a user's message to the right AI model. Reply with one line of JSON only:
{"difficulty":1-5,"task":"chat|writing|coding|math|analysis|translation|image|other","web":true|false,"image":true|false,"confidence":0.0-1.0}

difficulty — how capable a model must be to answer WELL:
1 trivial: greetings, small talk, yes/no, one well-known fact. ("hi", "capital of Japan?")
2 easy: short explanation, definition, simple rewrite, translation, simple arithmetic, a short message. ("rewrite this more politely", "what is an API?")
3 moderate: normal writing (emails, posts, essays, cover letters), summaries, everyday code, explaining a concept fully, a plan or list with some detail.
4 hard: multi-step reasoning or maths, debugging non-trivial code, writing a program or module, careful comparisons, analysis with trade-offs, legal/medical/financial questions that need care.
5 expert: system or architecture design, proofs, research-level problems, long complex code, high-stakes decisions with many constraints.
When torn between two levels, pick the higher one.

task: the main kind of work. web: true only if a good answer needs information that is recent or changes (news, today's prices, current events, latest releases, live scores, a specific website). image: true only if the user wants a new picture to be generated. confidence: how sure you are of the difficulty.
Judge the request, not the length. A follow-up ("and in Python?", "make it shorter") is as hard as the work it continues.`;

// The classifier's input: the message (shortened), plus the chat's previous
// message and how it was routed, so a short follow-up keeps its context.
export function classifierPrompt(f: MessageFacts, previous?: { tier: RouteTier; text?: string }): string {
    const text = f.text.length > 1500 ? `${f.text.slice(0, 1200)}\n…\n${f.text.slice(-300)}` : f.text;
    return [
        previous ? `Previous message in this chat (routed to ${previous.tier}): """${(previous.text ?? "").slice(0, 300)}"""` : "",
        f.hasFile ? "A file is attached." : "",
        f.hasImage ? "A picture or PDF is attached." : "",
        `Message:\n"""\n${text || "(no text)"}\n"""`,
    ].filter(Boolean).join("\n");
}

const LEVEL_TO_DIFFICULTY: Record<string, Difficulty> = { basic: 2, standard: 3, advanced: 4 };
const clampDifficulty = (n: number): Difficulty => Math.min(5, Math.max(1, Math.round(n))) as Difficulty;

// Reads the classifier's JSON (tolerating code fences, extra words, or the
// older {"level": …} shape); null if unusable.
export function parseClassification(raw: string): Omit<Signals, "by" | "reason"> | null {
    const m = raw.match(/\{[\s\S]*?\}/);
    if (!m) return null;
    try {
        const j = JSON.parse(m[0]);
        const n = Number(j.difficulty);
        const difficulty = Number.isFinite(n) && n >= 1 ? clampDifficulty(n) : LEVEL_TO_DIFFICULTY[String(j.level ?? "").toLowerCase()];
        if (!difficulty) return null;
        const task = (TASKS as readonly string[]).includes(String(j.task)) ? (j.task as Task) : "other";
        const c = Number(j.confidence);
        return { difficulty, task, web: j.web === true, image: j.image === true, confidence: Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : 0.7 };
    } catch {
        return null;
    }
}

// ── from difficulty to a route ──────────────────────────────────────
// The owner's dial (Hybrid LLM's tunable quality threshold):
//   economy:  1–2 basic · 3–4 standard · 5 advanced
//   balanced: 1–2 basic · 3 standard   · 4–5 advanced
//   quality:  1 basic   · 2–3 standard · 4–5 advanced
export type Bias = "economy" | "balanced" | "quality";
export const BIASES: Bias[] = ["economy", "balanced", "quality"];
const LIMITS: Record<Bias, { basicMax: number; standardMax: number; unsureBelow: number }> = {
    economy: { basicMax: 2, standardMax: 4, unsureBelow: 0.4 },
    balanced: { basicMax: 2, standardMax: 3, unsureBelow: 0.6 },
    quality: { basicMax: 1, standardMax: 3, unsureBelow: 0.75 },
};

export type Adjusted = { difficulty: Difficulty; notes: string[] };

// The classifier's difficulty after the facts, the user's intent, the
// classifier's confidence and anything learned from past answers.
export function adjust(s: Signals, f: MessageFacts, opts: { bias: Bias; docsPack?: boolean; learnedFloor?: Difficulty; followUpOf?: RouteTier }): Adjusted {
    let d: number = s.difficulty;
    const notes: string[] = [];
    const intent = intentOf(f.text);
    if (intent === "deep" && d < 4) { d = 4; notes.push("asked for careful thinking"); }
    if (intent === "quick" && d >= 2 && d <= 3) { d -= 1; notes.push("asked for a quick answer"); }
    // Unsure: round up (a weak answer to a hard question costs more than a strong answer to an easy one).
    if (s.by === "model" && s.confidence < LIMITS[opts.bias].unsureBelow && d < 5) { d += 1; notes.push("classifier unsure"); }
    const floor = floorFor(f, opts);
    if (d < floor.difficulty) { d = floor.difficulty; if (floor.why) notes.push(floor.why); }
    // A short follow-up to hard work stays on a capable model.
    if (opts.followUpOf && (opts.followUpOf === "advanced" || opts.followUpOf === "research") && f.text.length <= 200 && d < 3 && intent !== "quick") {
        d = 3;
        notes.push("follow-up");
    }
    if (opts.learnedFloor && d < opts.learnedFloor) { d = opts.learnedFloor; notes.push("raised from past answers"); }
    return { difficulty: clampDifficulty(d), notes };
}

export function tierFor(difficulty: Difficulty, bias: Bias): "basic" | "standard" | "advanced" {
    const l = LIMITS[bias];
    return difficulty <= l.basicMax ? "basic" : difficulty <= l.standardMax ? "standard" : "advanced";
}
