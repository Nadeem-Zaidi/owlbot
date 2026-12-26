// Custom apps: addresses, input passed to the target, ownership and the run route.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { AppService } from "../../src/core/apps/app_service";
import { checkSlug, inputText } from "../../src/core/apps/app_rules";
import { createAppRouter } from "../../src/routes/app_routes";

class FakeAppRepo {
    rows: any[] = [];
    async list(u: string) { return this.rows.filter((r) => r.user_id === u); }
    async get(id: string, u: string) { return this.rows.find((r) => r.id === id && r.user_id === u) ?? null; }
    async bySlug(s: string, u: string) { return this.rows.find((r) => r.slug === s && r.user_id === u) ?? null; }
    async create(u: string, a: any) {
        if (this.rows.some((r) => r.slug === a.slug)) return null;
        const row = { ...a, id: `app-${this.rows.length + 1}`, user_id: u };
        this.rows.push(row);
        return row;
    }
    async update(id: string, u: string, a: any) {
        if (this.rows.some((r) => r.slug === a.slug && r.id !== id)) return null;
        return Object.assign(await this.get(id, u), a);
    }
    async remove(id: string, u: string) { const n = this.rows.length; this.rows = this.rows.filter((r) => !(r.id === id && r.user_id === u)); return this.rows.length < n; }
}

function setup(runOnce?: (prompt: string, signal: AbortSignal) => Promise<any>) {
    const calls = { prompts: [] as string[], studio: [] as string[], created: 0, deleted: 0 };
    const service = new AppService({
        repo: new FakeAppRepo() as any,
        // u1 owns a1 and s1; nobody else can use them.
        agentRepo: { getAgent: async (id: string, u: string) => (id === "a1" && u === "u1" ? { id, name: "Jira" } : null) } as any,
        studioRepo: { get: async (id: string, u: string) => (id === "s1" && u === "u1" ? { id, name: "Triage" } : null) } as any,
        agents: { runOnce: async (_a: any, _u: string, _s: string, prompt: string, signal: AbortSignal) => { calls.prompts.push(prompt); return runOnce ? runOnce(prompt, signal) : { text: "done", error: null }; } } as any,
        studio: { run: async (_u: string, _id: string, input: string) => { calls.studio.push(input); return { id: 7, status: "running" }; } } as any,
        messages: { createSession: async () => ({ id: `s${++calls.created}` }), deleteSession: async () => { calls.deleted++; } } as any,
    });
    return { service, calls };
}
const body = (p: any = {}) => ({ name: "Stories", slug: "/jira-stories", target_type: "agent", target_id: "a1", html: "<p>hi</p>", css: "", js: " x()", ...p });
const status = (code: number) => (e: any) => e.status === code;

describe("app addresses", () => {
    it("accepts and normalises a normal address", () => {
        assert.equal(checkSlug("/Jira-Stories "), "jira-stories");
        assert.equal(checkSlug("q4-2026"), "q4-2026");
    });
    it("refuses pages the web app uses, paths the proxy sends to the API, and bad characters", () => {
        for (const s of ["agents", "/studio", "api", "apps", "upload-invoice", "deleted-items", "documents-x", "a/b", "a..b", "-a", "a--b", "a b", "<x>", "", "a", "x".repeat(61), null]) {
            assert.throws(() => checkSlug(s), status(400), String(s));
        }
    });
});

describe("app service", () => {
    it("passes text as it is and other values as JSON", () => {
        assert.equal(inputText("hello"), "hello");
        assert.deepEqual(JSON.parse(inputText({ epic: "Login", count: 5 })), { epic: "Login", count: 5 });
        assert.equal(inputText(undefined), "");
        assert.throws(() => inputText("x".repeat(50_001)), status(413));
    });

    it("keeps code exactly as typed and the address unique across users", async () => {
        const { service } = setup();
        const app = await service.create("u1", body());
        assert.equal(app.slug, "jira-stories");
        assert.equal(app.js, " x()");
        await assert.rejects(service.create("u1", body()), status(409));
        const other = await service.create("u1", body({ slug: "other" }));
        await assert.rejects(service.update("u1", other.id, body()), status(409));
        assert.equal((await service.update("u1", app.id, body({ name: "New" }))).name, "New");
    });

    it("stores the kind when the app is created and keeps it on update", async () => {
        const { service } = setup();
        const html = await service.create("u1", body());
        assert.equal(html.kind, "html");
        const app = await service.create("u1", body({ slug: "react-one", kind: "react" }));
        assert.equal(app.kind, "react");
        assert.equal((await service.update("u1", app.id, body({ slug: "react-one", kind: "html" }))).kind, "react");
        await assert.rejects(service.create("u1", body({ slug: "x1", kind: "vue" })), status(400));
    });

    it("is private, and only connects to agents and projects the user can use", async () => {
        const { service } = setup();
        const app = await service.create("u1", body());
        await assert.rejects(service.open("u2", "jira-stories"), status(404));
        await assert.rejects(service.get("u2", app.id), status(404));
        await assert.rejects(service.update("u2", app.id, body()), status(404));
        await assert.rejects(service.remove("u2", app.id), status(404));
        await assert.rejects(service.prepareRun("u2", app.id, "x"), status(404));
        await assert.rejects(service.create("u2", body({ slug: "mine" })), status(409));
        await assert.rejects(service.preparePreview("u2", { target_type: "agent", target_id: "a1", input: "x" }), status(409));
        await assert.rejects(service.preparePreview("u2", { target_type: "studio", target_id: "s1", input: "x" }), status(409));
    });

    it("runs a Studio project in the background", async () => {
        const { service, calls } = setup();
        const run = await service.preparePreview("u1", { target_type: "studio", target_id: "s1", input: { a: 1 } });
        assert.deepEqual(await run(new AbortController().signal), { status: "running", run_id: 7 });
        assert.deepEqual(JSON.parse(calls.studio[0]), { a: 1 });
    });

    it("limits parallel runs, and frees the slot and the hidden chat even when a run throws", async () => {
        const { service, calls } = setup(async () => { throw new Error("boom"); });
        const target = { target_type: "agent", target_id: "a1", input: "x" };
        const runs = [await service.preparePreview("u1", target), await service.preparePreview("u1", target), await service.preparePreview("u1", target)];
        await assert.rejects(service.preparePreview("u1", target), status(429));
        for (const r of runs) await assert.rejects(r(new AbortController().signal), /boom/);
        assert.equal(calls.deleted, 3);
        await service.preparePreview("u1", target);
    });
});

describe("app run route", () => {
    let server: any, base = "", aborted = false, started: () => void = () => {};
    const { service, calls } = setup(async (prompt, signal) => {
        if (prompt === "crash") throw new Error("secret detail");
        if (prompt === "hang") { started(); await new Promise<void>((r) => signal.addEventListener("abort", () => { aborted = true; r(); })); return { text: "", error: "stopped" }; }
        return { text: "answer", error: null };
    });
    before(async () => {
        const app = express();
        app.use(express.json(), (req: any, _res, next) => { req.user = { sub: "u1", uid: "u1" }; next(); });
        app.use("/api/apps", createAppRouter(service));
        await new Promise<void>((r) => { server = app.listen(0, () => r()); });
        base = `http://127.0.0.1:${server.address().port}/api/apps`;
    });
    after(() => { server.closeAllConnections(); server.close(); });
    const post = (path: string, b: any, signal?: AbortSignal) =>
        fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b), signal });

    it("creates, opens by address, runs and deletes", async () => {
        const app: any = await (await post("/", body())).json();
        assert.equal(((await (await fetch(`${base}/open/jira-stories`)).json()) as any).id, app.id);
        assert.equal(((await (await fetch(base)).json()) as any).apps[0].target_name, "Jira");
        const res = await post(`/${app.id}/run`, { input: { epic: "Login" } });
        assert.deepEqual(await res.json(), { status: "succeeded", output: "answer", error: null });
        assert.deepEqual(JSON.parse(calls.prompts.at(-1)!), { epic: "Login" });
        assert.equal((await fetch(`${base}/${app.id}`, { method: "DELETE" })).status, 204);
        assert.equal((await fetch(`${base}/open/jira-stories`)).status, 404);
    });

    it("refuses bad runs with a status code and hides internal errors", async () => {
        assert.equal((await post("/preview/run", { target_type: "agent", target_id: "a1", input: "" })).status, 400);
        assert.equal((await post("/preview/run", { input: "x" })).status, 400);
        const out: any = await (await post("/preview/run", { target_type: "agent", target_id: "a1", input: "crash" })).json();
        assert.deepEqual(out, { status: "failed", output: "", error: "Something went wrong" });
    });

    it("stops the agent when the page is closed", async () => {
        const gone = new AbortController();
        const running = new Promise<void>((r) => { started = r; });
        const req = post("/preview/run", { target_type: "agent", target_id: "a1", input: "hang" }, gone.signal).catch(() => {});
        await running;
        gone.abort();
        await req;
        for (let i = 0; i < 50 && !aborted; i++) await new Promise((r) => setTimeout(r, 20));
        assert.equal(aborted, true);
    });
});
