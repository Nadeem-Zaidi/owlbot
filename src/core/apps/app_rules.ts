// Custom Apps: a page the user writes (HTML + CSS + JavaScript, or React), opened at
// <web app>/<slug>, whose inputs go to one agent or Agent Studio project.

export class AppError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
    }
}

export type AppTargetType = "agent" | "studio";
export type AppTarget = { target_type: AppTargetType; target_id: string };
// "react": `js` holds the component's source (JSX/TypeScript, compiled in the
// browser by the web app) and `html` is empty. Fixed once the app is created.
export type AppKind = "html" | "react";
export type AppInput = AppTarget & { kind: AppKind; name: string; description: string; slug: string; html: string; css: string; js: string };

export const MAX_APP_INPUT_CHARS = 50_000;   // same as Agent Studio and Workflows
const MAX_CODE_CHARS = 300_000;

// First path segments the web app uses itself (owlbot_frontend src/app/App.tsx:
// add new pages here too), plus names worth keeping for later.
const RESERVED = new Set([
    "admin", "agents", "apps", "billing", "chathome", "credits", "developer", "join", "local-knowledge", "models",
    "code-tasks", "native-agents", "pipelines", "reminders", "search", "settings", "skills", "studio", "usage",
    "api", "assets", "healthz", "readyz", "metrics", "index", "favicon", "static", "public",
    "login", "logout", "signin", "signup", "sign-in", "sign-up", "auth", "account", "home", "help", "docs", "support", "terms", "privacy",
]);
// deploy/ec2/Caddyfile sends every path starting with these to the API.
const RESERVED_PREFIXES = ["upload", "delete", "documents"];

export function checkSlug(raw: unknown): string {
    const slug = (typeof raw === "string" ? raw : "").trim().toLowerCase().replace(/^\/+/, "");
    if (!slug) throw new AppError("Choose an address for the app");
    if (slug.length < 2 || slug.length > 60) throw new AppError("The address must be 2–60 characters");
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) throw new AppError("The address can use letters, numbers and single dashes, like jira-stories");
    if (RESERVED.has(slug)) throw new AppError(`/${slug} is used by Owl Bot itself — choose another address`);
    const prefix = RESERVED_PREFIXES.find((p) => slug.startsWith(p));
    if (prefix) throw new AppError(`The address can't start with "${prefix}" — choose another one`);
    return slug;
}

const text = (v: unknown, max: number, what: string, required = false): string => {
    const s = typeof v === "string" ? v.trim() : "";
    if (required && !s) throw new AppError(`${what} is required`);
    if (s.length > max) throw new AppError(`${what} must be at most ${max} characters`);
    return s;
};

// Code is kept exactly as typed (no trimming).
const code = (v: unknown, what: string): string => {
    const s = typeof v === "string" ? v : "";
    if (s.length > MAX_CODE_CHARS) throw new AppError(`${what} is too long (max ${MAX_CODE_CHARS.toLocaleString("en-US")} characters)`);
    if (s.includes("\u0000")) throw new AppError(`${what} contains a character that can't be saved`);
    return s;
};

export function parseTarget(b: any): AppTarget {
    const type = b?.target_type;
    if ((type !== "agent" && type !== "studio") || typeof b?.target_id !== "string" || !b.target_id) {
        throw new AppError("Choose the agent or Agent Studio project this app talks to");
    }
    return { target_type: type, target_id: b.target_id };
}

export function parseApp(b: any): AppInput {
    const kind = b?.kind ?? "html";
    if (kind !== "html" && kind !== "react") throw new AppError("Choose HTML or React");
    return {
        kind,
        name: text(b?.name, 80, "Name", true),
        description: text(b?.description, 300, "Description"),
        slug: checkSlug(b?.slug),
        ...parseTarget(b),
        html: code(b?.html, "The HTML"),
        css: code(b?.css, "The CSS"),
        js: code(b?.js, kind === "react" ? "The React code" : "The JavaScript"),
    };
}

// What the agent reads: text as it is, anything else as JSON.
export function inputText(input: unknown): string {
    const s = typeof input === "string" ? input : input === undefined || input === null ? "" : JSON.stringify(input, null, 2);
    if (s.length > MAX_APP_INPUT_CHARS) throw new AppError(`The input is too long (max ${MAX_APP_INPUT_CHARS.toLocaleString("en-US")} characters)`, 413);
    return s;
}
