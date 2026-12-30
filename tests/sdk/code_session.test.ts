// gluon-code's shared core (CodeSession): modes, "always" answers, deny
// rules, the write hook and read-only sessions. No server: the tools are
// called directly, the way the model's tool calls reach them.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Gluon } from "../../sdk/typescript/src/index";
import { CodeSession, withPrefix, type Answer, type SessionNotice } from "../../sdk/typescript/src/code/session";
import { Permissions } from "../../sdk/typescript/src/code/permissions";
import type { Approval } from "../../sdk/typescript/src/code/tools";

describe("CodeSession", () => {
    let root: string;
    before(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), "gluon-session-"));
    });
    after(async () => {
        await rm(root, { recursive: true, force: true });
    });

    const make = (o: { answers?: Answer[]; mode?: "ask" | "edits" | "auto"; deny?: string[]; edits?: boolean; writes?: unknown[] } = {}) => {
        const asked: (Approval & { canAlways: boolean })[] = [];
        const notices: SessionNotice[] = [];
        const answers = [...(o.answers ?? [])];
        const session = new CodeSession({
            gluon: new Gluon({ apiKey: "sk-gluon-test", baseUrl: "http://127.0.0.1:9" }),
            root,
            permissions: new Permissions([], o.deny ?? [], false, path.join(root, ".gluon", "settings.json")),
            ask: async (a) => { asked.push(a); return answers.shift() ?? "no"; },
            mode: o.mode,
            instructions: "test",
            onNotice: (n) => notices.push(n),
            edits: o.edits,
            ...(o.writes ? { writeFile: async (file: string, content: string, prev: string | null) => { o.writes!.push({ file, content, prev }); await writeFile(file, content, "utf8"); } } : {}),
        });
        const run = (name: string, args: Record<string, unknown>) => session.tools[name].run(args, { callId: "c" });
        return { session, asked, notices, run };
    };

    it("asks before an edit and passes the whole file to the UI", async () => {
        await writeFile(path.join(root, "a.txt"), "one\ntwo\n");
        const writes: any[] = [];
        const { asked, run } = make({ answers: ["yes"], writes });
        await run("edit_file", { path: "a.txt", old_text: "two", new_text: "TWO" });
        assert.equal(asked.length, 1);
        assert.equal(asked[0].kind, "edit");
        assert.equal(asked[0].canAlways, true);
        assert.equal(asked[0].file, path.join(root, "a.txt"));
        assert.equal(asked[0].before, "one\ntwo\n");
        assert.equal(asked[0].after, "one\nTWO\n");
        // Written through the hook, with the old text (for undo).
        assert.deepEqual(writes, [{ file: path.join(root, "a.txt"), content: "one\nTWO\n", prev: "one\ntwo\n" }]);
    });

    it("a declined edit isn't written", async () => {
        await writeFile(path.join(root, "b.txt"), "keep\n");
        const { run } = make({ answers: ["no"] });
        await assert.rejects(run("edit_file", { path: "b.txt", old_text: "keep", new_text: "gone" }), /declined/);
        assert.equal(await readFile(path.join(root, "b.txt"), "utf8"), "keep\n");
    });

    it('"always" on an edit switches to edits mode, so the next edit doesn\'t ask', async () => {
        await writeFile(path.join(root, "c.txt"), "x\n");
        const { session, asked, notices, run } = make({ answers: ["always"] });
        await run("edit_file", { path: "c.txt", old_text: "x", new_text: "y" });
        assert.equal(session.mode, "edits");
        assert.deepEqual(notices, [{ type: "mode", mode: "edits", reason: "always" }]);
        await run("write_file", { path: "new.txt", content: "hi\n" });
        assert.equal(asked.length, 1);
        assert.equal(await readFile(path.join(root, "new.txt"), "utf8"), "hi\n");
    });

    it('"always" on a command saves it to the project\'s allow list', async () => {
        const { asked, notices, run } = make({ answers: ["always"] });
        const r = await run("run_command", { command: "node --version" }) as { exit_code: number };
        assert.equal(r.exit_code, 0);
        assert.equal(asked[0].canAlways, true);
        assert.equal(notices[0]?.type, "remembered");
        const saved = JSON.parse(await readFile(path.join(root, ".gluon", "settings.json"), "utf8"));
        assert.deepEqual(saved.allow, ["node --version"]);
    });

    it("auto mode doesn't ask, but deny rules still block", async () => {
        const { asked, run } = make({ mode: "auto", deny: ["git push*"] });
        await assert.rejects(run("run_command", { command: "git push origin main" }), /blocked/);
        await run("write_file", { path: "auto.txt", content: "ok\n" });
        assert.equal(asked.length, 0);
    });

    it("a read-only session has no edit tools; extra tools are added", () => {
        const session = new CodeSession({
            gluon: new Gluon({ apiKey: "sk-gluon-test" }),
            root,
            permissions: new Permissions([], [], false),
            ask: async () => "no",
            instructions: "test",
            edits: false,
            commands: false,
            extraTools: { problems: { description: "d", run: () => "none" } },
        });
        assert.deepEqual(Object.keys(session.tools).sort(), ["list_files", "problems", "read_file", "search", "update_plan"]);
    });

    it("setModel and resume start or continue conversations", () => {
        const { session } = make();
        session.setModel("m1", "key:1");
        assert.equal(session.model, "m1");
        assert.equal(session.provider, "key:1");
        session.setModel(undefined, "key:1");
        assert.equal(session.provider, undefined);
        session.resume("conv-1");
        assert.equal(session.conversationId, "conv-1");
        session.reset();
        assert.equal(session.conversationId, undefined);
    });

    it("puts the project context in front of text or of a message with images", () => {
        assert.equal(withPrefix("fix it", "ctx\n"), "ctx\nfix it");
        const img = { type: "image" as const, data: "AAAA", media_type: "image/png" as const };
        assert.deepEqual(withPrefix([{ type: "text", text: "what's this?" }, img], "ctx\n"), [{ type: "text", text: "ctx\nwhat's this?" }, img]);
        assert.deepEqual(withPrefix([img], "ctx\n\n"), [{ type: "text", text: "ctx" }, img]);
    });
});
