// Coding tasks from chat: a real clone/branch/commit/push against a local
// bare repository, with a fake agent run and a fake GitHub API.
process.env.AGENT_SECRETS_KEY ??= "test-key-for-code-task-tests-0123456789abcdef";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CodeTaskService, taskEnv } from "../../src/core/code_tasks/code_task_service";

const root = path.join(__dirname, "..", "..");
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

let tmp: string;
before(() => { tmp = mkdtempSync(path.join(os.tmpdir(), "gluon-code-")); });
after(() => rmSync(tmp, { recursive: true, force: true }));

// A bare "GitHub" repository with one commit on main.
function bareRepo(name: string): string {
    const bare = path.join(tmp, `${name}.git`);
    const seed = path.join(tmp, `${name}-seed`);
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", seed]);
    writeFileSync(path.join(seed, "README.md"), "# Demo\n");
    sh(seed, "add", "-A");
    sh(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "init");
    sh(seed, "push", bare, "main");
    return bare;
}

function setup(opts: { agent?: (tools: Map<string, any>) => Promise<string>; owner?: boolean } = {}) {
    const bare = bareRepo(`r${Math.random().toString(36).slice(2, 8)}`);
    let n = 0;
    const db = { repos: [] as any[], tasks: [] as any[] };
    const calls: string[] = [];
    const notes: string[] = [];
    const prepared: any[] = [];
    const withRepo = (t: any) => { const r = db.repos.find((x) => x.id === t.repo_id); return { ...t, repo: r.repo, repo_name: r.name }; };
    const service = new CodeTaskService({
        repo: {
            repos: async (u) => db.repos.filter((r) => r.user_id === u),
            repo: async (id, u) => db.repos.find((r) => r.id === id && r.user_id === u) ?? null,
            addRepo: async (r) => { const row = { ...r, id: `repo${++n}`, created_at: new Date() }; db.repos.push(row); return row; },
            deleteRepo: async (id) => { const had = db.repos.some((r) => r.id === id); db.repos = db.repos.filter((r) => r.id !== id); return had; },
            addTask: async (t) => { const row = { ...t, id: `task${++n}`, number: db.tasks.length + 1, status: "queued", branch: null, pr_number: null, pr_url: null, summary: null, diff_stat: null, error: null, created_at: new Date(), updated_at: new Date() }; db.tasks.push(row); return row as any; },
            update: async (id, f) => { Object.assign(db.tasks.find((t) => t.id === id), f); },
            tasks: async (u) => db.tasks.filter((t) => t.user_id === u).map(withRepo).reverse(),
            task: async (u, num) => { const t = db.tasks.find((x) => x.user_id === u && x.number === num); return t ? withRepo(t) : null; },
            latest: async (u) => { const t = db.tasks.filter((x) => x.user_id === u).at(-1); return t ? withRepo(t) : null; },
        },
        github: {
            repoInfo: async (repo, token) => { calls.push(`info ${repo} ${token}`); return { defaultBranch: "main", canPush: token !== "read-only" }; },
            createPr: async (repo, _t, pr) => { calls.push(`pr ${repo} ${pr.head}->${pr.base}`); return { number: 7, url: `https://github.com/${repo}/pull/7` }; },
            mergePr: async (repo, _t, num) => { calls.push(`merge ${repo} ${num}`); },
            closePr: async (repo, _t, num) => { calls.push(`close ${repo} ${num}`); },
            prFiles: async () => [{ filename: "src/export.ts", status: "added", additions: 3, deletions: 0, patch: "+export const csv = true;" }],
        },
        runtime: {
            prepare: async (req: any) => {
                prepared.push(req);
                const tools = new Map(req.extraTools.map((t: any) => [t.name, t]));
                return {
                    runId: "r", sessionId: req.sessionId,
                    stream: async function* () {
                        const text = await (opts.agent ?? (async (t) => {
                            await t.get("write_file").execute({ path: "src/export.ts", content: "export const csv = true;\n" }, { signal: new AbortController().signal });
                            return "Added CSV export.";
                        }))(tools);
                        yield { type: "message", role: "assistant", content: [{ type: "text", text }] };
                    },
                } as any;
            },
        },
        session: async () => "scratch",
        notify: async (_u, text) => { notes.push(text); },
        isOwner: (email) => opts.owner !== false && email === "owner@example.com",
        workRoot: path.join(tmp, `work-${n}-${Math.random().toString(36).slice(2, 6)}`),
        remote: (repo, token) => { assert.equal(token, "ghp_secret"); assert.equal(repo, "me/demo"); return bare; },
    });
    const idle = () => (service as any).chain as Promise<void>;
    return { service, db, calls, notes, prepared, bare, idle };
}

describe("coding tasks", () => {
    it("uses the same tools as gluon-code (run npm run sync:code-tools after changing the SDK)", () => {
        for (const f of ["tools.ts", "diff.ts", "permissions.ts", "processes.ts"]) {
            assert.equal(readFileSync(path.join(root, "src/core/code_tasks/shared", f), "utf8"), readFileSync(path.join(root, "sdk/typescript/src/code", f), "utf8"), `${f} is out of date`);
        }
    });

    it("only owners connect repositories, and tokens are stored encrypted", async () => {
        const { service, db } = setup();
        await assert.rejects(service.connectRepo("u1", "someone@example.com", { repo: "me/demo", token: "x" }), /only its owners/);
        await assert.rejects(service.connectRepo("u1", "owner@example.com", { repo: "not a repo", token: "x" }), /owner\/name/);
        await assert.rejects(service.connectRepo("u1", "owner@example.com", { repo: "me/demo", token: "read-only" }), /not push/);
        const repo = await service.connectRepo("u1", "owner@example.com", { repo: "https://github.com/me/demo.git", token: "ghp_secret" });
        assert.equal(repo.name, "demo");
        assert.equal((repo as any).token_enc, undefined);
        assert.ok(!db.repos[0].token_enc.includes("ghp_secret"));
        assert.equal((await service.listRepos("u1"))[0].repo, "me/demo");
        assert.equal(JSON.stringify(await service.listRepos("u1")).includes("token"), false);
    });

    it("runs a task from chat: branch, commit, push, PR, then /diff and /merge", async () => {
        const { service, db, calls, notes, prepared, bare, idle } = setup();
        assert.match((await service.command("u1", "/code", "add CSV export"))!, /Connect a GitHub repository/);
        await service.connectRepo("u1", "owner@example.com", { repo: "me/demo", token: "ghp_secret" });
        const started = await service.command("u1", "/code", "add CSV export to reports");
        assert.match(started!, /Task #1\*\* started on me\/demo/);
        await idle();

        const task = db.tasks[0];
        assert.equal(task.status, "pr_open", task.error);
        assert.equal(task.branch, "gluon/task-1-add-csv-export-to-reports");
        // The branch reached the "GitHub" repo with the agent's file and a commit by Gluon.
        assert.equal(sh(bare, "show", `${task.branch}:src/export.ts`), "export const csv = true;");
        assert.equal(sh(bare, "log", "-1", "--format=%an|%s", task.branch), "Gluon|Gluon: add CSV export to reports");
        assert.equal(sh(bare, "rev-parse", "main"), sh(bare, "rev-parse", `${task.branch}~1`), "main is untouched");
        assert.ok(calls.includes("pr me/demo gluon/task-1-add-csv-export-to-reports->main"));
        assert.match(task.diff_stat, /src\/export\.ts/);
        assert.match(notes[0], /Task #1\*\* is ready for review: PR #7[\s\S]*Added CSV export[\s\S]*\/merge 1/);
        // The run: the coding channel, its own instructions and tools, the long limits.
        assert.equal(prepared[0].channel, "code");
        assert.deepEqual(prepared[0].limits, { maxRounds: 150, maxMinutes: 45 });
        assert.deepEqual(prepared[0].extraTools.map((t: any) => t.name).sort(), ["edit_file", "list_files", "read_file", "run_command", "search", "update_plan", "write_file"]);
        assert.match(prepared[0].instructions, /me\/demo/);
        // The work folder is cleaned up.
        assert.deepEqual(readdirSync((service as any).workRoot), []);

        assert.match((await service.command("u1", "/diff", ""))!, /🆕 src\/export\.ts \(\+3 −0\)[\s\S]*csv = true/);
        assert.match((await service.command("u1", "/tasks", ""))!, /#1 🔍 add CSV export to reports — demo \(PR #7\)/);
        assert.match((await service.command("u1", "/merge", "1"))!, /Merged PR #7 into me\/demo/);
        assert.ok(calls.includes("merge me/demo 7"));
        assert.match((await service.command("u1", "/merge", "1"))!, /no open pull request \(it's merged\)/);
        assert.match((await service.command("u1", "/close", "#9"))!, /No task #9/);
        assert.equal(await service.command("u1", "/help", ""), null);
    });

    it("reports no changes and failures, and picks the repository by name", async () => {
        const { service, db, notes, idle } = setup({ agent: async () => "Nothing needed changing." });
        await service.connectRepo("u1", "owner@example.com", { repo: "me/demo", token: "ghp_secret" });
        await service.connectRepo("u1", "owner@example.com", { repo: "me/demo", token: "ghp_secret", name: "second" });
        assert.match((await service.command("u1", "/code", "fix it"))!, /Which repository\?/);
        assert.match((await service.command("u1", "/code", "second: fix it"))!, /started/);
        await idle();
        assert.equal(db.tasks[0].status, "no_changes");
        assert.equal(db.tasks[0].repo_id, db.repos[1].id);
        assert.match(notes[0], /made no changes[\s\S]*Nothing needed/);

        const failing = setup({ agent: async (t) => { await t.get("write_file").execute({ path: "../outside.txt", content: "x" }, { signal: new AbortController().signal }).catch(() => {}); throw new Error("model exploded"); } });
        await failing.service.connectRepo("u1", "owner@example.com", { repo: "me/demo", token: "ghp_secret" });
        await failing.service.start("u1", { prompt: "do it" });
        await failing.idle();
        assert.equal(failing.db.tasks[0].status, "failed");
        assert.match(failing.notes[0], /failed: model exploded/);
        assert.equal(existsSync(path.join((failing.service as any).workRoot, "..", "outside.txt")), false, "the agent can't write outside the clone");
    });

    it("keeps the server's secrets out of task commands", () => {
        process.env.GLUON_TEST_SECRET = "s3cret";
        const env = taskEnv("/tmp/home");
        delete process.env.GLUON_TEST_SECRET;
        assert.equal(env.GLUON_TEST_SECRET, undefined);
        assert.equal(env.AGENT_SECRETS_KEY, undefined);
        assert.equal(env.HOME, "/tmp/home");
        assert.equal(env.CI, "1");
        assert.ok(env.PATH || env.Path);
    });
});
