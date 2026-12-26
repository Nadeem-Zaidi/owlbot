import { NextFunction, Request, Response, Router } from "express";
import type { AppRunResult, AppService } from "../core/apps/app_service";
import { appRunRateLimit } from "../infra/rate_limit";

type Handler = (req: Request, res: Response) => Promise<unknown>;

const h = (fn: Handler) => (req: Request, res: Response, _next: NextFunction) => {
    fn(req, res).catch((err: any) => {
        const status = Number(err?.status ?? err?.statusCode) || 500;
        if (status >= 500) console.error("[apps] request failed:", err);
        if (!res.headersSent) res.status(status).json({ message: status >= 500 ? "Something went wrong" : err?.message ?? "Request failed" });
    });
};

const HEARTBEAT_MS = 15_000;

// Agents can take minutes, longer than some proxies wait for a silent answer:
// a space now and then keeps the connection open (JSON allows leading spaces).
// The status code is sent by then, so failures are reported in the body.
async function sendRun(res: Response, run: (signal: AbortSignal) => Promise<AppRunResult>) {
    const gone = new AbortController();
    res.on("close", () => gone.abort());   // the page was closed: stop the agent
    res.status(200).type("application/json");
    const beat = setInterval(() => res.write(" "), HEARTBEAT_MS);
    let result: AppRunResult;
    try {
        result = await run(gone.signal);
    } catch (err) {
        if (!gone.signal.aborted) console.error("[apps] run failed:", err);
        result = { status: "failed", output: "", error: "Something went wrong" };
    } finally {
        clearInterval(beat);
    }
    if (!gone.signal.aborted) res.end(JSON.stringify(result));
}

// /api/apps — the signed-in user's custom apps. The code is returned as JSON
// and rendered by the web app in a sandboxed frame; it's never served as
// text/html from this origin.
export function createAppRouter(apps: AppService): Router {
    const r = Router();
    const uid = (req: Request) => req.user!.sub;
    const id = (req: Request) => String(req.params.id);
    const limit = appRunRateLimit();
    r.get("/", h(async (req, res) => res.json({ apps: await apps.list(uid(req)) })));
    r.post("/", h(async (req, res) => res.status(201).json(await apps.create(uid(req), req.body))));
    r.get("/open/:slug", h(async (req, res) => res.json(await apps.open(uid(req), String(req.params.slug)))));
    r.post("/preview/run", limit, h(async (req, res) => sendRun(res, await apps.preparePreview(uid(req), req.body))));
    r.get("/:id", h(async (req, res) => res.json(await apps.get(uid(req), id(req)))));
    r.put("/:id", h(async (req, res) => res.json(await apps.update(uid(req), id(req), req.body))));
    r.delete("/:id", h(async (req, res) => { await apps.remove(uid(req), id(req)); res.status(204).end(); }));
    r.post("/:id/run", limit, h(async (req, res) => sendRun(res, await apps.prepareRun(uid(req), id(req), req.body?.input))));
    return r;
}
