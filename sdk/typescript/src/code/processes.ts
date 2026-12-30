// Shared with the Gluon server like tools.ts (npm run sync:code-tools):
// Node's own modules only.
//
// How gluon-code starts commands: in which shell, and as background
// processes (dev servers, watchers, `docker compose up`) that keep running
// while the agent works: their output is kept, so it can read it, wait for a
// line ("listening on"), type into them and stop them.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";

// default: cmd.exe on Windows, sh elsewhere.
export type ShellName = "default" | "cmd" | "powershell" | "bash";
export const SHELLS: ShellName[] = ["default", "cmd", "powershell", "bash"];
export const isShell = (v: unknown): v is ShellName => typeof v === "string" && (SHELLS as string[]).includes(v);

const WIN = process.platform === "win32";

// Git for Windows' bash (not WSL's bash.exe in System32).
function gitBash(): string {
    for (const dir of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")]) {
        if (!dir) continue;
        const file = path.join(dir, "Git", "bin", "bash.exe");
        if (existsSync(file)) return file;
    }
    return "bash";
}

// For the tools' descriptions, e.g. "Windows, PowerShell".
export function shellLabel(shell: ShellName = "default"): string {
    const os = WIN ? "Windows" : process.platform;
    if (shell === "powershell") return `${os}, PowerShell`;
    if (shell === "bash") return `${os}, bash`;
    return WIN ? "Windows, cmd.exe" : `${os}, sh`;
}

export type SpawnOptions = { cwd: string; env?: NodeJS.ProcessEnv; shell?: ShellName; stdin?: "ignore" | "pipe" };

// Starts a command line in the chosen shell. On Mac/Linux it gets its own
// process group, so stopping it also stops what it started.
export function spawnShell(command: string, o: SpawnOptions): ChildProcess {
    const base = { cwd: o.cwd, env: o.env ?? process.env, windowsHide: true, detached: !WIN, stdio: [o.stdin ?? "ignore", "pipe", "pipe"] as ["ignore" | "pipe", "pipe", "pipe"] };
    const shell = o.shell ?? "default";
    if (shell === "powershell") return spawn(WIN ? "powershell.exe" : "pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], base);
    if (shell === "bash") return spawn(WIN ? gitBash() : "bash", ["-c", command], base);
    return spawn(command, { ...base, shell: true });
}

// Stops a process and everything it started. sync: when this process is exiting.
export function killTree(child: ChildProcess, sync = false) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (WIN) {
        const args = ["/pid", String(child.pid), "/T", "/F"];
        if (sync) spawnSync("taskkill", args, { windowsHide: true });
        else spawn("taskkill", args, { windowsHide: true }).on("error", () => child.kill());
        return;
    }
    const pid = child.pid;
    try { process.kill(-pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
    if (sync) return;
    setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) { try { process.kill(-pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
    }, 3000).unref?.();
}

export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "");

export type ProcessInfo = {
    id: string;              // p1, p2, …
    name: string;
    command: string;
    running: boolean;
    exitCode: number | null;
    startedAt: number;
};

// What a front end can show: a terminal per process, a list of what's running.
export type ProcessHooks = {
    onStart?(p: ProcessInfo): void;
    onOutput?(id: string, chunk: string): void;
    onExit?(p: ProcessInfo): void;
};

type Entry = ProcessInfo & {
    child: ChildProcess;
    buf: string;             // the newest output (at most KEEP characters)
    dropped: number;         // characters dropped from the front of buf
    readAt: number;          // how far the agent has read (counting dropped ones)
    wake: Set<() => void>;
};

const KEEP = 200_000;

export type WaitResult = "matched" | "exited" | "timeout" | "stopped";

export class BackgroundProcesses {
    static readonly MAX_RUNNING = 6;
    private procs = new Map<string, Entry>();
    private next = 1;

    constructor(public hooks: ProcessHooks = {}) {}

    list(): ProcessInfo[] {
        return [...this.procs.values()].map(info);
    }

    running(): ProcessInfo[] {
        return this.list().filter((p) => p.running);
    }

    get(id: string): ProcessInfo | undefined {
        const e = this.procs.get(id);
        return e && info(e);
    }

    start(command: string, o: SpawnOptions & { name?: string }): ProcessInfo {
        if (this.running().length >= BackgroundProcesses.MAX_RUNNING) {
            throw new Error(`${BackgroundProcesses.MAX_RUNNING} background processes are already running. Stop one first (stop_process).`);
        }
        const child = spawnShell(command, { ...o, stdin: "pipe" });
        const id = `p${this.next++}`;
        const e: Entry = { id, name: (o.name?.trim() || command).slice(0, 60), command, running: true, exitCode: null, startedAt: Date.now(), child, buf: "", dropped: 0, readAt: 0, wake: new Set() };
        this.procs.set(id, e);
        const onData = (d: Buffer | string) => {
            const chunk = stripAnsi(String(d));
            e.buf += chunk;
            if (e.buf.length > KEEP) { const cut = e.buf.length - KEEP; e.buf = e.buf.slice(cut); e.dropped += cut; }
            this.hooks.onOutput?.(id, chunk);
            for (const w of [...e.wake]) w();
        };
        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        child.stdin?.on("error", () => { /* it exited */ });
        const exited = (code: number | null) => {
            if (!e.running) return;
            e.running = false;
            e.exitCode = code;
            this.hooks.onExit?.(info(e));
            for (const w of [...e.wake]) w();
        };
        child.on("error", (err) => { onData(`\n${err.message}\n`); exited(null); });
        child.on("close", (code) => exited(code));
        this.hooks.onStart?.(info(e));
        // Keep only the last finished ones around.
        const done = [...this.procs.values()].filter((p) => !p.running);
        for (const p of done.slice(0, Math.max(0, done.length - 10))) this.procs.delete(p.id);
        return info(e);
    }

    // The output the agent hasn't read yet (the last `max` characters of it).
    read(id: string, max = 20_000): { info: ProcessInfo; output: string } {
        const e = this.entry(id);
        const total = e.dropped + e.buf.length;
        const from = Math.max(e.readAt, e.dropped);
        let output = e.buf.slice(from - e.dropped);
        const lost = (from - e.readAt) + Math.max(0, output.length - max);
        if (output.length > max) output = output.slice(-max);
        if (lost > 0) output = `…[${lost} earlier characters not shown]…\n${output}`;
        e.readAt = total;
        return { info: info(e), output };
    }

    // Waits until new output (since the agent last read) matches `re`, the
    // process exits, `ms` pass, or the signal stops the answer.
    waitFor(id: string, re: RegExp | null, ms: number, signal?: AbortSignal): Promise<WaitResult> {
        const e = this.entry(id);
        const from = e.readAt;
        const matched = () => !!re && re.test(e.buf.slice(Math.max(0, from - e.dropped)));
        if (matched()) return Promise.resolve("matched");
        if (!e.running) return Promise.resolve("exited");
        if (signal?.aborted) return Promise.resolve("stopped");
        return new Promise((resolve) => {
            const finish = (r: WaitResult) => {
                clearTimeout(timer);
                e.wake.delete(check);
                signal?.removeEventListener("abort", onAbort);
                resolve(r);
            };
            const check = () => { if (matched()) finish("matched"); else if (!e.running) finish("exited"); };
            const onAbort = () => finish("stopped");
            const timer = setTimeout(() => finish("timeout"), ms);
            e.wake.add(check);
            signal?.addEventListener("abort", onAbort, { once: true });
        });
    }

    // Types into the process (e.g. an answer to its question).
    write(id: string, text: string) {
        const e = this.entry(id);
        if (!e.running || !e.child.stdin || e.child.stdin.destroyed) throw new Error(`${id} isn't running.`);
        e.child.stdin.write(text);
    }

    // Stops it and waits (a few seconds at most) for it to end.
    async stop(id: string): Promise<ProcessInfo> {
        const e = this.entry(id);
        if (!e.running) return info(e);
        killTree(e.child);
        await this.waitFor(id, null, 5000);
        return info(e);
    }

    // Everything, right away (a chat or the app closing).
    stopAll(sync = false) {
        for (const e of this.procs.values()) if (e.running) killTree(e.child, sync);
    }

    private entry(id: string): Entry {
        const e = this.procs.get(String(id ?? "").trim());
        if (!e) throw new Error(`No background process "${id}". list_processes shows them.`);
        return e;
    }
}

const info = (e: Entry): ProcessInfo => ({ id: e.id, name: e.name, command: e.command, running: e.running, exitCode: e.exitCode, startedAt: e.startedAt });
