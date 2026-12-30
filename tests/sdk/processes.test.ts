// gluon-code's commands with real child processes: live output, no stdin
// for run_command, and background processes (start, wait for a line, type
// into, stop) through the tools and CodeSession's approvals.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Gluon } from "../../sdk/typescript/src/index";
import { CodeSession, type Answer } from "../../sdk/typescript/src/code/session";
import { Permissions } from "../../sdk/typescript/src/code/permissions";
import { BackgroundProcesses, isShell } from "../../sdk/typescript/src/code/processes";
import { runCommand, codingTools } from "../../sdk/typescript/src/code/tools";
import type { Approval } from "../../sdk/typescript/src/code/tools";

describe("gluon-code processes", () => {
    let root: string;
    const started: BackgroundProcesses[] = [];
    const node = `"${process.execPath}"`;
    before(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), "gluon-proc-"));
        // Prints, then waits for input; "ready" after a moment; echoes what it's sent.
        await writeFile(path.join(root, "server.js"), [
            "console.log('starting');",
            "setTimeout(() => console.log('ready on 4321'), 150);",
            "process.stdin.on('data', (d) => console.log('got ' + String(d).trim()));",
            "setInterval(() => {}, 1000);",
        ].join("\n"));
        await writeFile(path.join(root, "ask.js"), "process.stdin.on('data', () => {}).on('end', () => console.log('no input'));");
        await writeFile(path.join(root, "count.js"), "for (let i = 1; i <= 3; i++) console.log('line ' + i); process.exit(3);");
    });
    after(async () => {
        for (const p of started) p.stopAll(true);
        await new Promise((r) => setTimeout(r, 300));
        await rm(root, { recursive: true, force: true });
    });

    it("run_command streams output, keeps the exit code and gives no input", async () => {
        const chunks: string[] = [];
        const r = await runCommand(`${node} count.js`, root, 20_000, undefined, process.env, { onOutput: (c) => chunks.push(c) });
        assert.equal(r.exit_code, 3);
        assert.match(chunks.join(""), /line 1[\s\S]*line 3/);
        // A command waiting for input gets end-of-input instead of hanging.
        const asked = await runCommand(`${node} ask.js`, root, 20_000);
        assert.match(asked.stdout, /no input/);
    });

    it("runs a background process: wait for a line, read, type into it, stop", async () => {
        const seen: string[] = [];
        const procs = new BackgroundProcesses({ onExit: (p) => seen.push(`exit ${p.id}`) });
        started.push(procs);
        const p = procs.start(`${node} server.js`, { cwd: root, name: "dev server" });
        assert.equal(p.id, "p1");
        assert.equal(await procs.waitFor(p.id, /ready on \d+/, 10_000), "matched");
        assert.match(procs.read(p.id).output, /starting[\s\S]*ready on 4321/);
        // Read again: only what's new.
        assert.equal(procs.read(p.id).output, "");
        procs.write(p.id, "hello\n");
        assert.equal(await procs.waitFor(p.id, /got hello/, 10_000), "matched");
        const end = await procs.stop(p.id);
        assert.equal(end.running, false);
        assert.deepEqual(seen, ["exit p1"]);
        assert.throws(() => procs.write(p.id, "x"), /isn't running/);
        assert.throws(() => procs.read("p9"), /No background process/);
    });

    it("the tools ask first, honour deny rules and are gone in a read-only session", async () => {
        const asked: Approval[] = [];
        const procs = new BackgroundProcesses();
        started.push(procs);
        const tools = codingTools({
            root,
            approve: async (a) => { asked.push(a); return true; },
            permissions: new Permissions([], ["docker system prune*"], false),
            processes: procs,
        });
        const out: any = await tools.start_process.run({ command: `${node} server.js`, wait_for: "ready", wait_seconds: 10 }, { callId: "c1" });
        assert.equal(out.waited, "wait_for matched");
        assert.equal(out.status, "running");
        assert.equal(asked[0].kind, "command");
        assert.match(asked[0].title, /background/);
        const list = String(await tools.list_processes.run({}, { callId: "c2" }));
        assert.match(list, /p1 · running/);
        // The reply comes back with process_input, or with the next process_output.
        const typed: any = await tools.process_input.run({ id: "p1", text: "ping" }, { callId: "c3" });
        const more: any = await tools.process_output.run({ id: "p1", wait_for: "got ping", wait_seconds: 10 }, { callId: "c4" });
        assert.match(typed.output + more.output, /got ping/);
        const stopped: any = await tools.stop_process.run({ id: "p1" }, { callId: "c5" });
        assert.match(stopped.status, /exited/);
        await assert.rejects(tools.start_process.run({ command: "docker system prune -af" }, { callId: "c6" }), /blocked/);
        await assert.rejects(tools.process_output.run({ id: "p7" }, { callId: "c7" }), /No background process/);

        const readOnly = codingTools({ root, approve: async () => true, commands: false, processes: procs });
        assert.equal(readOnly.start_process, undefined);
        assert.equal(readOnly.run_command, undefined);
        assert.ok(isShell("powershell") && !isShell("zsh"));
    });

    it("typing into a process never offers \"always\", and dispose stops the session's processes", async () => {
        const asked: (Approval & { canAlways: boolean })[] = [];
        const answers: Answer[] = ["yes", "yes"];
        const session = new CodeSession({
            gluon: new Gluon({ apiKey: "sk-gluon-test", baseUrl: "http://127.0.0.1:9" }),
            root,
            permissions: new Permissions([], [], false, path.join(root, ".gluon", "settings.json")),
            ask: async (a) => { asked.push(a); return answers.shift() ?? "no"; },
            instructions: "test",
        });
        started.push(session.processes!);
        await session.tools.start_process.run({ command: `${node} server.js`, wait_for: "ready", wait_seconds: 10 }, { callId: "a" });
        await session.tools.process_input.run({ id: "p1", text: "y" }, { callId: "b" });
        assert.equal(asked[1].canAlways, false);
        session.dispose();
        assert.equal(await session.processes!.waitFor("p1", null, 10_000), "exited");
    });
});
