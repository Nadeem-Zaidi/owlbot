// Shared with the Gluon server (coding tasks from chat): this file, diff.ts,
// permissions.ts and processes.ts are copied to src/core/code_tasks/shared by
// `npm run sync:code-tools` and must only import Node's own modules.
//
// The tools gluon-code gives the model: look around a project, read, search,
// edit and write files, and run commands — all inside one folder (the
// project root) and, for edits and commands, only with the user's approval.
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { changeSummary } from "./diff";
import type { Permissions } from "./permissions";
import { killTree, shellLabel, spawnShell, type BackgroundProcesses, type ShellName } from "./processes";

// A step of the model's plan for the task (update_plan).
export type PlanStep = { step: string; status: "pending" | "in_progress" | "done" };

// What the user is asked to approve.
export type Approval = {
    kind: "edit" | "command";
    // One line, e.g. "Edit src/app.ts" or "Run npm test".
    title: string;
    // A diff or the command, shown under the title.
    detail: string;
    // Edits only: the file (absolute path) and its whole text before and
    // after, for a UI that shows its own diff (the VS Code extension).
    file?: string;
    before?: string;
    after?: string;
    // false: never offer "always" (e.g. text typed into a process).
    remember?: false;
};
// true: go ahead. false: the user said no.
export type Approver = (a: Approval) => Promise<boolean>;

// The SDK's LocalTools shape (kept here so this file stands alone).
export type CodingTool = {
    description: string;
    parameters?: { type: "object"; properties?: Record<string, unknown>; required?: string[] };
    parallel?: boolean;
    run(args: any, ctx: { callId: string; signal?: AbortSignal }): unknown | Promise<unknown>;
};
export type CodingTools = Record<string, CodingTool>;

// Folders nobody wants listed or searched.
export const IGNORED = new Set([".git", "node_modules", "dist", "build", "out", ".next", ".nuxt", "coverage", "__pycache__", ".venv", "venv", ".turbo", ".cache", "target", ".idea", ".vscode"]);

const MAX_READ_BYTES = 400_000;
const MAX_LIST = 600;
const MAX_MATCHES = 200;
const MAX_SEARCH_FILE = 1_000_000;
const MAX_OUTPUT = 30_000;

export class ToolFailure extends Error {}

// A path from the model → an absolute path inside root. Refuses anything
// outside it, including through a symlink.
export async function inside(root: string, p: unknown): Promise<string> {
    const raw = typeof p === "string" && p.trim() ? p.trim() : ".";
    const abs = path.resolve(root, raw);
    const rel = path.relative(root, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new ToolFailure(`"${raw}" is outside the project folder. Only paths inside ${root} can be used.`);
    // The deepest part that exists must also resolve inside root.
    let probe = abs;
    for (;;) {
        try {
            const real = await fs.realpath(probe);
            const realRoot = await fs.realpath(root);
            const r = path.relative(realRoot, real);
            if (r.startsWith("..") || path.isAbsolute(r)) throw new ToolFailure(`"${raw}" leads outside the project folder (through a link).`);
            return abs;
        } catch (err) {
            if (err instanceof ToolFailure) throw err;
            const parent = path.dirname(probe);
            if (parent === probe) return abs;
            probe = parent;
        }
    }
}

const rel = (root: string, abs: string) => path.relative(root, abs).split(path.sep).join("/") || ".";
const isBinary = (buf: Buffer) => buf.subarray(0, 8000).includes(0);

async function* walk(dir: string, depth: number): AsyncGenerator<{ abs: string; dir: boolean }> {
    let entries: import("node:fs").Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (IGNORED.has(e.name)) continue;
            yield { abs, dir: true };
            if (depth > 1) yield* walk(abs, depth - 1);
        } else if (e.isFile()) yield { abs, dir: false };
    }
}

// "*.ts", "src/**/*.tsx" → a RegExp over "/"-separated relative paths.
export function globToRegExp(glob: string): RegExp {
    let re = "";
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === "*" && glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; }
        else if (c === "*") re += "[^/]*";
        else if (c === "?") re += "[^/]";
        else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(glob.includes("/") ? `^${re}$` : `(^|/)${re}$`, "i");
}

// Keeps the start and the end of long output (errors are usually at the end).
export function clip(text: string, max = MAX_OUTPUT): string {
    const t = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    if (t.length <= max) return t;
    const head = Math.floor(max * 0.25);
    return `${t.slice(0, head)}\n…[${t.length - max} characters omitted]…\n${t.slice(-(max - head))}`;
}

export type ToolOptions = {
    root: string;
    approve: Approver;
    // Skip the question for file edits (--auto-edit). Commands always ask unless `yes`.
    autoEdit?: boolean;
    // Never ask (--yes). Use only in a throwaway folder or a container.
    yes?: boolean;
    // Tells the UI a tool is working (e.g. prints a line).
    onActivity?: (line: string) => void;
    // Commands allowed or blocked by settings files (see permissions.ts).
    permissions?: Permissions;
    // The plan changed (update_plan).
    onPlan?: (steps: PlanStep[]) => void;
    // The environment commands run with (default: this process's). The server
    // passes a minimal one, so a repository's scripts never see its secrets.
    env?: NodeJS.ProcessEnv;
    // false: no run_command tool at all.
    commands?: boolean;
    // false: no edit_file / write_file (read-only, e.g. an untrusted folder).
    edits?: boolean;
    // Writes an approved edit (default: straight to disk). An editor passes
    // its own, so the change goes through it (undo, open tabs). `before` is
    // null for a new file.
    writeFile?: (file: string, content: string, before: string | null) => Promise<void>;
    // The shell commands run in (default: cmd.exe on Windows, sh elsewhere).
    shell?: ShellName;
    // Background processes (start_process & co.); none when left out.
    processes?: BackgroundProcesses;
    // A command's output as it comes (for a UI that shows it live), by tool call id.
    commandEvents?: {
        start?(callId: string, command: string): void;
        output?(callId: string, chunk: string): void;
        end?(callId: string, result: CommandResult): void;
    };
};

export type CommandResult = { exit_code: number | null; timed_out?: true; stdout: string; stderr: string };

const writeToDisk = async (file: string, content: string) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, "utf8");
};

export function codingTools(o: ToolOptions): CodingTools {
    const { root } = o;
    const ask = async (a: Approval) => {
        if (o.yes || (a.kind === "edit" && o.autoEdit)) return true;
        return o.approve(a);
    };
    const activity = (line: string) => o.onActivity?.(line);
    const write = o.writeFile ?? writeToDisk;

    const tools: CodingTools = {
        list_files: {
            description: "Lists the files and folders in a folder of the project (skips .git, node_modules, build output). Start here to find your way around.",
            parallel: true,
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Folder, relative to the project root (default: the root)" },
                    depth: { type: "integer", description: "How many levels down (1–6, default 2)" },
                },
                required: [],
            },
            run: async (a) => {
                const dir = await inside(root, a.path);
                const depth = Math.min(6, Math.max(1, Math.round(Number(a.depth) || 2)));
                activity(`List ${rel(root, dir)}`);
                const lines: string[] = [];
                for await (const e of walk(dir, depth)) {
                    if (lines.length >= MAX_LIST) { lines.push(`…more (use a deeper path)`); break; }
                    lines.push(rel(root, e.abs) + (e.dir ? "/" : ""));
                }
                return lines.length ? lines.join("\n") : "(empty folder)";
            },
        },

        read_file: {
            description: "Reads a text file of the project, with line numbers. Read a file before editing it. For long files read a part with offset/limit.",
            parallel: true,
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "File, relative to the project root" },
                    offset: { type: "integer", description: "First line to read (default 1)" },
                    limit: { type: "integer", description: "How many lines (default 800)" },
                },
                required: ["path"],
            },
            run: async (a) => {
                const file = await inside(root, a.path);
                const stat = await fs.stat(file).catch(() => null);
                if (!stat?.isFile()) throw new ToolFailure(`No file "${rel(root, file)}".`);
                if (stat.size > MAX_READ_BYTES * 10) throw new ToolFailure(`"${rel(root, file)}" is ${Math.round(stat.size / 1e6)} MB — too big to read.`);
                const buf = await fs.readFile(file);
                if (isBinary(buf)) throw new ToolFailure(`"${rel(root, file)}" is a binary file.`);
                const all = buf.toString("utf8").split(/\r?\n/);
                const start = Math.max(1, Math.round(Number(a.offset) || 1));
                const count = Math.min(4000, Math.max(1, Math.round(Number(a.limit) || 800)));
                activity(`Read ${rel(root, file)}`);
                const width = String(Math.min(all.length, start + count)).length;
                let out = all.slice(start - 1, start - 1 + count).map((l, i) => `${String(start + i).padStart(width)}│${l}`).join("\n");
                if (out.length > MAX_READ_BYTES) out = out.slice(0, MAX_READ_BYTES) + "\n…[cut]";
                const end = Math.min(all.length, start - 1 + count);
                return end < all.length ? `${out}\n…(lines ${start}–${end} of ${all.length}; read on with offset ${end + 1})` : out;
            },
        },

        search: {
            description: "Searches the project's text files for a regular expression and returns matching lines as path:line: text.",
            parallel: true,
            parameters: {
                type: "object",
                properties: {
                    pattern: { type: "string", description: "Regular expression (JavaScript syntax)" },
                    path: { type: "string", description: "Folder to search in (default: the root)" },
                    glob: { type: "string", description: "Only files matching this, e.g. *.ts or src/**/*.tsx" },
                    case_sensitive: { type: "boolean", description: "Default false" },
                },
                required: ["pattern"],
            },
            run: async (a) => {
                let re: RegExp;
                try { re = new RegExp(String(a.pattern ?? ""), a.case_sensitive ? "" : "i"); } catch (err) { throw new ToolFailure(`Not a valid regular expression: ${(err as Error).message}`); }
                const dir = await inside(root, a.path);
                const only = typeof a.glob === "string" && a.glob.trim() ? globToRegExp(a.glob.trim()) : null;
                activity(`Search ${re.source}${only ? ` in ${a.glob}` : ""}`);
                const hits: string[] = [];
                outer: for await (const e of walk(dir, 50)) {
                    if (e.dir) continue;
                    const r = rel(root, e.abs);
                    if (only && !only.test(r)) continue;
                    const stat = await fs.stat(e.abs).catch(() => null);
                    if (!stat || stat.size > MAX_SEARCH_FILE) continue;
                    const buf = await fs.readFile(e.abs).catch(() => null);
                    if (!buf || isBinary(buf)) continue;
                    const lines = buf.toString("utf8").split(/\r?\n/);
                    for (let i = 0; i < lines.length; i++) {
                        if (re.test(lines[i])) {
                            hits.push(`${r}:${i + 1}: ${lines[i].trim().slice(0, 300)}`);
                            if (hits.length >= MAX_MATCHES) { hits.push("…more matches (narrow the search)"); break outer; }
                        }
                    }
                }
                return hits.length ? hits.join("\n") : "No matches.";
            },
        },

        edit_file: {
            description: "Changes part of a file: replaces old_text, which must appear exactly once (include a few lines around it), with new_text. Read the file first; copy old_text exactly, without line numbers. The user approves each edit.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "File, relative to the project root" },
                    old_text: { type: "string", description: "The exact text to replace" },
                    new_text: { type: "string", description: "What to put instead" },
                    replace_all: { type: "boolean", description: "Replace every occurrence instead of exactly one (default false)" },
                },
                required: ["path", "old_text", "new_text"],
            },
            run: async (a) => {
                const file = await inside(root, a.path);
                const name = rel(root, file);
                const before = await fs.readFile(file, "utf8").catch(() => null);
                if (before === null) throw new ToolFailure(`No file "${name}". Use write_file to create one.`);
                const oldText = String(a.old_text ?? "");
                const newText = String(a.new_text ?? "");
                if (!oldText) throw new ToolFailure("old_text is empty.");
                // Match the file's line endings.
                const crlf = before.includes("\r\n");
                const fix = (t: string) => (crlf ? t.replace(/\r?\n/g, "\r\n") : t);
                const from = before.includes(oldText) ? oldText : fix(oldText);
                const count = before.split(from).length - 1;
                if (count === 0) throw new ToolFailure(`old_text wasn't found in ${name}. Read the file again and copy the text exactly.`);
                if (count > 1 && !a.replace_all) throw new ToolFailure(`old_text appears ${count} times in ${name}. Include more surrounding lines, or set replace_all.`);
                const after = a.replace_all ? before.split(from).join(fix(newText)) : before.replace(from, () => fix(newText));
                if (after === before) return "No change: new_text is the same as old_text.";
                if (!(await ask({ kind: "edit", title: `Edit ${name}`, detail: changeSummary(before, after), file, before, after }))) {
                    throw new ToolFailure("The user declined this edit. Don't try it again — ask what they'd like instead.");
                }
                await write(file, after, before);
                activity(`Edited ${name}`);
                return `Edited ${name}${count > 1 ? ` (${count} places)` : ""}.`;
            },
        },

        write_file: {
            description: "Creates a file, or replaces a whole file, with the given content. Prefer edit_file for changes to an existing file. The user approves it.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "File, relative to the project root" },
                    content: { type: "string", description: "The complete new content" },
                },
                required: ["path", "content"],
            },
            run: async (a) => {
                const file = await inside(root, a.path);
                const name = rel(root, file);
                const content = String(a.content ?? "");
                const before = await fs.readFile(file, "utf8").catch(() => null);
                if (before === content) return `No change: ${name} already has this content.`;
                const detail = before === null ? changeSummary("", content) : changeSummary(before, content);
                if (!(await ask({ kind: "edit", title: before === null ? `Create ${name}` : `Overwrite ${name}`, detail, file, before: before ?? "", after: content }))) {
                    throw new ToolFailure("The user declined writing this file. Don't try it again — ask what they'd like instead.");
                }
                await write(file, content, before);
                activity(`${before === null ? "Created" : "Wrote"} ${name}`);
                return `${before === null ? "Created" : "Wrote"} ${name} (${content.split("\n").length} lines).`;
            },
        },

        update_plan: {
            description: "Keeps your plan for the task, shown to the user as a checklist. For a task with several steps, call it first with all the steps, then again whenever a step starts or is done (send the whole list each time; exactly one step in_progress while you work). Skip it for quick one-step tasks.",
            parallel: true,
            parameters: {
                type: "object",
                properties: {
                    steps: {
                        type: "array",
                        description: "Every step, in order",
                        items: {
                            type: "object",
                            properties: {
                                step: { type: "string", description: "What this step does, in a few words" },
                                status: { type: "string", enum: ["pending", "in_progress", "done"] },
                            },
                            required: ["step", "status"],
                        },
                    },
                },
                required: ["steps"],
            },
            run: async (a) => {
                if (!Array.isArray(a.steps) || !a.steps.length) throw new ToolFailure("steps must be a non-empty list of { step, status }.");
                const steps: PlanStep[] = a.steps.slice(0, 50).map((x: any) => ({
                    step: String(x?.step ?? "").slice(0, 200) || "(step)",
                    status: x?.status === "done" || x?.status === "in_progress" ? x.status : "pending",
                }));
                o.onPlan?.(steps);
                const done = steps.filter((x) => x.status === "done").length;
                return `Plan updated: ${done} of ${steps.length} done.`;
            },
        },

        run_command: {
            description: `Runs one shell command in the project folder (${shellLabel(o.shell)}) and waits for it to finish, then returns its exit code and output: tests, builds, git, linters, docker. Each command starts in a fresh shell (a cd doesn't carry over; chain with &&) and gets no input (a command that asks a question fails). The user approves each command. ${o.processes ? "For servers, watchers and anything else that keeps running (npm run dev, docker compose up), use start_process instead." : "Don't start servers or watchers that never exit."} Don't run destructive commands unless the user asked for exactly that.`,
            parameters: {
                type: "object",
                properties: {
                    command: { type: "string", description: "The command line" },
                    timeout_seconds: { type: "integer", description: "Stop it after this long (5–1800, default 300)" },
                },
                required: ["command"],
            },
            run: async (a, ctx) => {
                const command = String(a.command ?? "").trim();
                if (!command) throw new ToolFailure("command is empty.");
                const rule = o.permissions?.decide(command) ?? { decision: "ask" as const };
                if (rule.decision === "deny") {
                    activity(`✗ ${command} — blocked by the rule "${rule.rule}"`);
                    throw new ToolFailure(`This command is blocked by the user's settings (rule "${rule.rule}"). Don't run it or a variant of it; find another way or ask the user.`);
                }
                if (rule.decision === "ask" && !(await ask({ kind: "command", title: `Run in ${path.basename(root)}`, detail: command }))) {
                    throw new ToolFailure("The user declined this command. Don't run it again — ask what they'd like instead.");
                }
                const seconds = Math.min(1800, Math.max(5, Math.round(Number(a.timeout_seconds) || 300)));
                activity(`$ ${command}`);
                const ev = o.commandEvents;
                ev?.start?.(ctx.callId, command);
                const result = await runCommand(command, root, seconds * 1000, ctx.signal, o.env, { shell: o.shell, onOutput: ev?.output && ((d) => ev.output!(ctx.callId, d)) });
                ev?.end?.(ctx.callId, result);
                return result;
            },
        },
    };
    if (o.processes) Object.assign(tools, backgroundTools(o, o.processes, ask, activity));
    if (o.commands === false) {
        for (const name of ["run_command", ...BACKGROUND_TOOLS]) delete (tools as Partial<CodingTools>)[name];
    }
    if (o.edits === false) {
        delete (tools as Partial<CodingTools>).edit_file;
        delete (tools as Partial<CodingTools>).write_file;
    }
    return tools;
}

export function runCommand(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal, env: NodeJS.ProcessEnv = process.env, opts: { shell?: ShellName; onOutput?: (chunk: string) => void } = {}): Promise<CommandResult> {
    return new Promise((resolve) => {
        // No input: a command that asks a question gets end-of-input and fails instead of hanging.
        const child = spawnShell(command, { cwd, env: { ...env, CI: env.CI ?? "1", FORCE_COLOR: "0" }, shell: opts.shell, stdin: "ignore" });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        const cap = 4 * MAX_OUTPUT;
        child.stdout?.on("data", (d) => { stdout = (stdout + d).slice(-cap); opts.onOutput?.(String(d)); });
        child.stderr?.on("data", (d) => { stderr = (stderr + d).slice(-cap); opts.onOutput?.(String(d)); });
        const kill = () => killTree(child);
        const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
        const onAbort = () => kill();
        signal?.addEventListener("abort", onAbort, { once: true });
        let finished = false;
        const done = (code: number | null) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            resolve({ exit_code: code, ...(timedOut ? { timed_out: true as const } : {}), stdout: clip(stdout), stderr: clip(stderr) });
        };
        child.on("error", (err) => { stderr += String(err.message); done(null); });
        child.on("close", (code) => done(code));
    });
}

// The background tools: start a process that keeps running, read its output
// (waiting for a line if needed), type into it, stop it, list them.
export const BACKGROUND_TOOLS = ["start_process", "process_output", "process_input", "stop_process", "list_processes"];

function backgroundTools(o: ToolOptions, procs: BackgroundProcesses, ask: (a: Approval) => Promise<boolean>, activity: (line: string) => void): CodingTools {
    const { root } = o;
    const pattern = (v: unknown): RegExp | null => {
        if (typeof v !== "string" || !v.trim()) return null;
        try { return new RegExp(v, "i"); } catch (err) { throw new ToolFailure(`wait_for isn't a valid regular expression: ${(err as Error).message}`); }
    };
    const seconds = (v: unknown, fallback: number) => Math.min(600, Math.max(0, Math.round(Number(v ?? fallback) || 0)));
    const status = (p: { running: boolean; exitCode: number | null }) => (p.running ? "running" : `exited with code ${p.exitCode ?? "?"}`);
    const report = (id: string, waited?: string) => {
        const { info, output } = procs.read(id);
        return { id: info.id, name: info.name, status: status(info), ...(waited ? { waited } : {}), output: clip(output, 20_000) || "(no new output)" };
    };
    const known = (id: unknown) => {
        try { return procs.get(String(id ?? "").trim()) ?? null; } catch { return null; }
    };

    return {
        start_process: {
            description: `Starts a command that keeps running in the background, in the project folder (${shellLabel(o.shell)}): a dev server, a watcher, \`docker compose up\`, a database. Returns its id (p1, p2, …) and its first output. Pass wait_for (a regular expression, e.g. "listening on|ready") to wait until that shows up. Then use process_output to check on it, process_input to type into it and stop_process when you're done. The user approves it like run_command.`,
            parameters: {
                type: "object",
                properties: {
                    command: { type: "string", description: "The command line" },
                    name: { type: "string", description: "A short name, e.g. \"dev server\"" },
                    wait_for: { type: "string", description: "Wait until the output matches this regular expression" },
                    wait_seconds: { type: "integer", description: "How long to wait, 0–600 (default: 60 with wait_for, else 3)" },
                },
                required: ["command"],
            },
            run: async (a, ctx) => {
                const command = String(a.command ?? "").trim();
                if (!command) throw new ToolFailure("command is empty.");
                const re = pattern(a.wait_for);
                const rule = o.permissions?.decide(command) ?? { decision: "ask" as const };
                if (rule.decision === "deny") {
                    activity(`✗ ${command} — blocked by the rule "${rule.rule}"`);
                    throw new ToolFailure(`This command is blocked by the user's settings (rule "${rule.rule}"). Don't run it or a variant of it; find another way or ask the user.`);
                }
                if (rule.decision === "ask" && !(await ask({ kind: "command", title: `Start in the background in ${path.basename(root)}`, detail: command }))) {
                    throw new ToolFailure("The user declined this command. Don't run it again — ask what they'd like instead.");
                }
                let p;
                try { p = procs.start(command, { cwd: root, env: { ...(o.env ?? process.env), FORCE_COLOR: "0" }, shell: o.shell, name: typeof a.name === "string" ? a.name : undefined }); } catch (err) { throw new ToolFailure((err as Error).message); }
                activity(`Started ${p.id} in the background: ${command}`);
                const waited = await procs.waitFor(p.id, re, seconds(a.wait_seconds, re ? 60 : 3) * 1000, ctx.signal);
                return report(p.id, re ? (waited === "matched" ? "wait_for matched" : waited === "timeout" ? "wait_for didn't show up in time (still running)" : waited) : undefined);
            },
        },

        process_output: {
            description: "A background process's new output since you last looked, and whether it's still running. Pass wait_for (a regular expression) and/or wait_seconds to wait for more first (e.g. until a rebuild finishes).",
            parallel: true,
            parameters: {
                type: "object",
                properties: {
                    id: { type: "string", description: "The process id, e.g. p1" },
                    wait_for: { type: "string", description: "Wait until new output matches this regular expression" },
                    wait_seconds: { type: "integer", description: "How long to wait at most, 0–600 (default: 30 with wait_for, else 0)" },
                },
                required: ["id"],
            },
            run: async (a, ctx) => {
                if (!known(a.id)) throw new ToolFailure(`No background process "${a.id}". list_processes shows them.`);
                const re = pattern(a.wait_for);
                const secs = seconds(a.wait_seconds, re ? 30 : 0);
                const waited = secs > 0 || re ? await procs.waitFor(String(a.id).trim(), re, secs * 1000, ctx.signal) : undefined;
                return report(String(a.id).trim(), waited);
            },
        },

        process_input: {
            description: "Types text into a background process (its standard input), e.g. an answer to a question it asks. A newline is added unless enter is false. The user approves it.",
            parameters: {
                type: "object",
                properties: {
                    id: { type: "string", description: "The process id, e.g. p1" },
                    text: { type: "string", description: "What to type" },
                    enter: { type: "boolean", description: "Press Enter after it (default true)" },
                },
                required: ["id", "text"],
            },
            run: async (a) => {
                const p = known(a.id);
                if (!p) throw new ToolFailure(`No background process "${a.id}". list_processes shows them.`);
                const text = String(a.text ?? "");
                if (!(await ask({ kind: "command", title: `Type into ${p.id} (${p.name})`, detail: text, remember: false }))) {
                    throw new ToolFailure("The user declined typing this. Ask what they'd like instead.");
                }
                try { procs.write(p.id, a.enter === false ? text : `${text}\n`); } catch (err) { throw new ToolFailure((err as Error).message); }
                await new Promise((r) => setTimeout(r, 500));
                return report(p.id);
            },
        },

        stop_process: {
            description: "Stops a background process (and what it started). Stop the ones you started when you no longer need them.",
            parameters: { type: "object", properties: { id: { type: "string", description: "The process id, e.g. p1" } }, required: ["id"] },
            run: async (a) => {
                const p = known(a.id);
                if (!p) throw new ToolFailure(`No background process "${a.id}". list_processes shows them.`);
                const end = await procs.stop(p.id);
                activity(`Stopped ${p.id}`);
                return report(end.id);
            },
        },

        list_processes: {
            description: "Lists the background processes: id, name, command and whether each is still running.",
            parallel: true,
            parameters: { type: "object", properties: {}, required: [] },
            run: async () => {
                const list = procs.list();
                return list.length ? list.map((p) => `${p.id} · ${status(p)} · ${p.name}${p.name !== p.command ? ` · ${p.command}` : ""}`).join("\n") : "No background processes.";
            },
        },
    };
}
