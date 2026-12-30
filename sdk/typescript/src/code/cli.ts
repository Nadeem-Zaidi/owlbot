#!/usr/bin/env node
// gluon-code: a coding agent in your terminal, on your Gluon models and
// agents. It works in the folder you start it in: it reads and searches the
// code there, edits files and runs commands — asking you first.
//
//   cd my-project
//   GLUON_API_KEY=sk-gluon-… npx gluon-code
//   npx gluon-code -p "why does npm test fail?"     (one question, then exit)
import { existsSync } from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { banner } from "./banner";
import { Gluon, GluonError, type ModelInfo, type StreamEvent } from "../index";
import type { PlanStep } from "./tools";
import { Permissions } from "./permissions";
import { isShell, SHELLS, type ShellName } from "./processes";
import { CodeSession, DEFAULT_MAX_MINUTES, DEFAULT_MAX_ROUNDS, isMode, MODES, type Asker, type Mode, type SessionNotice } from "./session";

export { DEFAULT_MAX_MINUTES, DEFAULT_MAX_ROUNDS, projectContext } from "./session";

const HELP = `gluon-code — a coding agent for the folder you run it in

Usage: gluon-code [options] [prompt]

Options:
  -m, --model <id>      model to use (see /models; default: the app's default model)
  -a, --agent <id>      talk to one of your Gluon agents instead of a model
  -p, --print           answer the prompt, print the reply and exit
      --auto-edit       edit files without asking (commands still ask)
      --auto, --yes     never ask (same as /mode auto) — use on committed code
                        (deny rules in settings still apply)
      --max-rounds <n>  tool rounds per answer (1–200, default ${DEFAULT_MAX_ROUNDS})
      --max-minutes <n> minutes per answer (1–180, default ${DEFAULT_MAX_MINUTES})
      --shell <name>    the shell for commands: ${SHELLS.join(", ")} (default: GLUON_SHELL,
                        else cmd.exe on Windows and sh elsewhere)
      --cwd <folder>    project folder (default: the current folder)
      --base-url <url>  your Gluon server (default: GLUON_BASE_URL or http://localhost:3000)
  -h, --help            this help

Needs GLUON_API_KEY (an sk-gluon-… key from Gluon → Developer API).
Project instructions: GLUON.md or AGENTS.md in the folder, if there is one.
Settings: .gluon/settings.json in the project and in your home folder —
  { "allow": ["npm test", "npm run *"], "deny": ["git push*"], "autoEdit": false }
  allow: commands that run without asking (simple commands only, * = anything);
  deny: commands that never run. Answer "a" at a prompt to add a command to allow.

In the chat: /help, /new (fresh conversation), /models, /model <number or id>,
  /mode [ask|edits|auto] (how much it asks; /auto for short), /permissions,
  /ps (background processes it started), /stop <id>, /exit.
Background processes (dev servers, docker compose up…) stop when you quit.
Set GLUON_NO_BANNER=1 to skip the title at start.
Ctrl+C stops the current answer; Ctrl+C again (or Ctrl+D) quits.`;

type Args = { model?: string; agent?: string; print: boolean; autoEdit: boolean; yes: boolean; cwd: string; baseUrl?: string; prompt: string; maxRounds: number; maxMinutes: number; shell: ShellName };

export function parseArgs(argv: string[]): Args | "help" {
    const envShell = process.env.GLUON_SHELL;
    const a: Args = { print: false, autoEdit: false, yes: false, cwd: process.cwd(), prompt: "", maxRounds: DEFAULT_MAX_ROUNDS, maxMinutes: DEFAULT_MAX_MINUTES, shell: isShell(envShell) ? envShell : "default" };
    const whole = (v: string, name: string, max: number) => {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${name} must be a whole number from 1 to ${max}`);
        return n;
    };
    const rest: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const v = argv[i];
        const next = () => {
            const n = argv[++i];
            if (n === undefined) throw new Error(`${v} needs a value`);
            return n;
        };
        if (v === "-h" || v === "--help") return "help";
        else if (v === "-m" || v === "--model") a.model = next();
        else if (v === "-a" || v === "--agent") a.agent = next();
        else if (v === "-p" || v === "--print") a.print = true;
        else if (v === "--auto-edit") a.autoEdit = true;
        else if (v === "--yes" || v === "--auto") a.yes = true;
        else if (v === "--max-rounds") a.maxRounds = whole(next(), v, 200);
        else if (v === "--max-minutes") a.maxMinutes = whole(next(), v, 180);
        else if (v === "--cwd") a.cwd = path.resolve(next());
        else if (v === "--shell") {
            const sh = next();
            if (!isShell(sh)) throw new Error(`--shell must be one of ${SHELLS.join(", ")}`);
            a.shell = sh;
        }
        else if (v === "--base-url") a.baseUrl = next();
        else if (v.startsWith("-") && v !== "-") throw new Error(`Unknown option ${v} (see --help)`);
        else rest.push(v);
    }
    a.prompt = rest.join(" ").trim();
    return a;
}

// ── output ──
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = paint("2");
const bold = paint("1");
const red = paint("31");
const green = paint("32");
const cyan = paint("36");
const yellow = paint("33");

let atLineStart = true;
const out = (s: string) => {
    if (!s) return;
    process.stdout.write(s);
    atLineStart = s.endsWith("\n");
};
const line = (s: string) => out(`${atLineStart ? "" : "\n"}${s}\n`);

const colorDiff = (detail: string) => detail.split("\n").map((l) =>
    l.startsWith("+ ") ? green(l) : l.startsWith("- ") ? red(l) : l.startsWith("@@") ? cyan(l) : dim(l)).join("\n");

async function main(): Promise<number> {
    let args: Args | "help";
    try { args = parseArgs(process.argv.slice(2)); } catch (err) { console.error(red(String((err as Error).message))); return 2; }
    if (args === "help") { console.log(HELP); return 0; }
    const opts = args;
    if (!process.env.GLUON_API_KEY) {
        console.error(red("Set GLUON_API_KEY to an sk-gluon-… key (Gluon → Developer API → Create key)."));
        return 2;
    }
    const root = opts.cwd;
    if (!existsSync(root)) { console.error(red(`No folder ${root}`)); return 2; }

    const gluon = new Gluon({ baseUrl: opts.baseUrl });
    const interactive = !opts.print && process.stdin.isTTY;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    // A question that a stopped run (Ctrl+C) cancels: null.
    const question = (q: string, signal?: AbortSignal) => new Promise<string | null>((resolve) => {
        if (signal?.aborted) return resolve(null);
        signal?.addEventListener("abort", () => resolve(null), { once: true });
        rl.question(q, signal ? { signal } : {}, resolve);
    });

    let permissions: Permissions;
    try { permissions = await Permissions.load(root); } catch (err) { console.error(red((err as Error).message)); return 2; }

    const ask: Asker = async (a, signal) => {
        if (!process.stdin.isTTY) {
            line(yellow(`✗ ${a.title} — not approved (no terminal to ask in; use --auto-edit or --yes)`));
            return "no";
        }
        line(`${bold(yellow(`? ${a.title}`))}\n${a.kind === "edit" ? colorDiff(a.detail) : cyan(`  $ ${a.detail}`)}`);
        const choices = a.kind === "edit" ? "[y]es / [n]o / [a]lways for edits" : a.canAlways ? "[y]es / [n]o / [a]lways allow this command" : "[y]es / [n]o";
        const answer = (await question(`${choices} › `, signal))?.trim().toLowerCase() ?? "";
        atLineStart = true;
        if (a.canAlways && (answer === "a" || answer === "always")) return "always";
        return answer === "y" || answer === "yes" ? "yes" : "no";
    };
    const notice = (n: SessionNotice) => {
        if (n.type === "mode" && n.reason === "always") line(dim("Mode: edits — file edits won't ask again (/mode to change)."));
        if (n.type === "remembered") line(dim(`Saved to ${path.relative(root, n.file)} — it runs without asking from now on.`));
    };
    const showPlan = (steps: PlanStep[]) => line(steps.map((s) =>
        s.status === "done" ? green(`  ✓ ${s.step}`) : s.status === "in_progress" ? bold(cyan(`  ▸ ${s.step}`)) : dim(`  ○ ${s.step}`)).join("\n"));

    const session = new CodeSession({
        gluon, root, permissions, ask,
        agent: opts.agent,
        model: opts.model,
        mode: opts.yes ? "auto" : opts.autoEdit || permissions.autoEdit ? "edits" : "ask",
        limits: { maxRounds: opts.maxRounds, maxMinutes: opts.maxMinutes },
        onPlan: showPlan,
        onActivity: (l) => line(dim(`● ${l}`)),
        onNotice: notice,
        shell: opts.shell,
        // A command's output as it runs (dimmed).
        commandEvents: { output: (_id, chunk) => out(dim(chunk.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""))) },
        processHooks: { onExit: (p) => line(dim(`■ ${p.id} (${p.name}) ended — exit code ${p.exitCode ?? "?"}`)) },
    });
    // Background processes end with gluon-code.
    process.on("exit", () => session.dispose(true));
    const tools = session.tools;
    let listed: ModelInfo[] = [];

    let running = null as AbortController | null;
    rl.on("SIGINT", () => {
        if (running) { running.abort(); line(yellow("■ stopped")); return; }
        rl.close();
    });

    // false: the answer failed (the exit code in --print mode).
    const turn = async (prompt: string): Promise<boolean> => {
        running = new AbortController();
        const signal = running.signal;
        try {
            for await (const e of session.send(prompt, signal)) show(e);
            return true;
        } catch (err) {
            if (signal.aborted) return false;
            line(red(`✗ ${err instanceof GluonError ? err.message : String((err as Error)?.message ?? err)}`));
            return false;
        } finally {
            running = null;
            if (!atLineStart) out("\n");
        }
    };

    const show = (e: StreamEvent) => {
        if (e.type === "text") out(e.delta);
        else if (e.type === "tool" && e.status === "started" && e.name && !(e.name in tools)) line(dim(`● ${e.name}`));
        else if (e.type === "file") line(dim(`📎 ${e.file.filename} — gluon.files.download("${e.file.id}")`));
        else if (e.type === "done") {
            const u = e.result.usage;
            line(dim(`— ${e.result.model}${u?.total_tokens ? ` · ${u.total_tokens.toLocaleString()} tokens` : ""}`));
        }
    };

    if (!opts.print) {
        if (process.stdout.isTTY && !process.env.GLUON_NO_BANNER) console.log(`\n${banner(process.stdout.columns ?? 80, cyan, yellow)}\n`);
        console.log(`${bold("Gluon Code")} ${dim(`· ${root}`)}`);
        console.log(dim(opts.agent ? `agent ${opts.agent}` : `model ${session.model ?? "the app's default"} · mode ${session.mode} · /help for commands`));
    }
    const ok = opts.prompt ? await turn(opts.prompt) : true;
    if (!interactive) { rl.close(); return ok ? 0 : 1; }

    for (;;) {
        const text = await new Promise<string | null>((resolve) => {
            const onClose = () => resolve(null);
            rl.once("close", onClose);
            rl.question(`\n${cyan("›")} `, (answer) => { rl.off("close", onClose); resolve(answer); });
        });
        if (text === null) break;
        const t = text.trim();
        if (!t) continue;
        if (t === "/exit" || t === "/quit") break;
        if (t === "/help") { console.log(HELP); continue; }
        if (t === "/permissions") {
            line(`${bold("Run without asking:")} ${permissions.allow.join(", ") || dim("none")}`);
            line(`${bold("Never run:")} ${permissions.deny.join(", ") || dim("none")}`);
            line(`${bold("Mode:")} ${MODES[session.mode]}`);
            line(dim("Change them in .gluon/settings.json (this project) or ~/.gluon/settings.json (all projects)."));
            continue;
        }
        if (t === "/new") { session.reset(); line(dim("New conversation.")); continue; }
        if (t === "/ps") {
            const list = session.processes?.list() ?? [];
            if (!list.length) line(dim("No background processes."));
            for (const p of list) line(`${p.running ? green("●") : dim("○")} ${p.id}  ${p.name}${p.running ? "" : dim(` (exit ${p.exitCode ?? "?"})`)}`);
            continue;
        }
        const [cmd, ...rest] = t.split(/\s+/);
        const arg = rest.join(" ");
        if (cmd === "/stop") {
            const p = arg ? session.processes?.get(arg) : undefined;
            if (!p) { line(yellow(arg ? `No background process ${arg} — /ps lists them.` : "Use /stop <id> (see /ps).")); continue; }
            await session.processes!.stop(p.id);
            line(dim(`Stopped ${p.id}.`));
            continue;
        }
        if (cmd === "/mode" || cmd === "/auto") {
            const want = cmd === "/auto" ? "auto" : arg.toLowerCase();
            if (!want) { line(`${bold("Mode:")} ${MODES[session.mode]}\n${dim("Change with /mode ask | edits | auto")}`); continue; }
            if (!isMode(want)) { line(yellow(`Unknown mode "${want}" — use ask, edits or auto.`)); continue; }
            session.setMode(want as Mode);
            line(`${bold("Mode:")} ${MODES[session.mode]}`);
            if (session.mode === "auto") line(yellow("  Edits and commands now run without asking (\"deny\" rules still apply). Use it on code that's committed in git."));
            continue;
        }
        if (cmd === "/models" && !arg) {
            try {
                const list = await session.listModels();
                listed = list.models;
                listed.forEach((m, i) => line(`${session.isCurrent(m, list) ? green("●") : " "} ${String(i + 1).padStart(2)}. ${m.model} ${dim(m.provider_label)}`));
                line(dim("Switch with /model <number> (or /model <id>)."));
            } catch (err) { line(red(`✗ ${(err as Error).message}`)); }
            continue;
        }
        if (cmd === "/model" || cmd === "/models") {
            if (opts.agent) { line(yellow("Talking to an agent: it uses its own model.")); continue; }
            const n = /^\d+$/.test(arg) ? Number(arg) : NaN;
            if (!Number.isNaN(n)) {
                const m = listed[n - 1];
                if (!m) { line(yellow(listed.length ? `No model #${n} — run /models.` : "Run /models first, then /model <number>.")); continue; }
                session.setModel(m.model, m.provider);
            } else {
                session.setModel(arg || undefined);
            }
            const label = session.provider ? listed.find((m) => m.provider === session.provider)?.provider_label : null;
            line(dim(`Model: ${session.model ?? "the app's default"}${label ? ` (${label})` : ""} — new conversation`));
            continue;
        }
        if (t.startsWith("/")) { line(yellow(`Unknown command ${t} — /help lists them.`)); continue; }
        await turn(t);
    }
    rl.close();
    return 0;
}

if (typeof require !== "undefined" && require.main === module) {
    main().then((code) => process.exit(code), (err) => { console.error(red(String(err?.stack ?? err))); process.exit(1); });
}
