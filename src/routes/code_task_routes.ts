import { Request, Response, Router } from "express";
import { CodeTaskError, CodeTaskService } from "../core/code_tasks/code_task_service";
import { GitError } from "../core/code_tasks/git";

// /api/code-tasks — coding tasks (also started from WhatsApp/Telegram with /code).
//   GET    /repos · POST /repos { name, repo, token, branch? } · DELETE /repos/:id
//   GET    /            the tasks
//   POST   /            { repo?, prompt } start one
//   GET    /:n/diff     changed files and patches
//   POST   /:n/merge · /:n/close · /:n/cancel
export function createCodeTaskRouter(tasks: CodeTaskService): Router {
    const r = Router();
    const uid = (req: Request) => req.user!.sub;
    const h = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
        fn(req, res).catch((err: any) => {
            const status = err instanceof CodeTaskError || err instanceof GitError ? err.status : Number(err?.status) || 500;
            if (status >= 500 && !(err instanceof GitError)) console.error("[code-tasks] request failed:", err);
            if (!res.headersSent) res.status(status).json({ message: status >= 500 && !(err instanceof GitError) ? "Something went wrong" : err.message });
        });
    };
    const n = (req: Request) => String(req.params.n);
    r.get("/repos", h(async (req, res) => res.json(await tasks.listRepos(uid(req)))));
    r.post("/repos", h(async (req, res) => res.status(201).json(await tasks.connectRepo(uid(req), req.user?.email, req.body))));
    r.delete("/repos/:id", h(async (req, res) => { await tasks.deleteRepo(uid(req), String(req.params.id)); res.status(204).send(); }));
    r.get("/", h(async (req, res) => res.json(await tasks.list(uid(req)))));
    r.post("/", h(async (req, res) => res.status(201).json(await tasks.start(uid(req), { repo: req.body?.repo, prompt: req.body?.prompt }))));
    r.get("/:n/diff", h(async (req, res) => res.json(await tasks.diff(uid(req), n(req), 200_000))));
    r.post("/:n/merge", h(async (req, res) => res.json(await tasks.merge(uid(req), n(req)))));
    r.post("/:n/close", h(async (req, res) => res.json(await tasks.close(uid(req), n(req)))));
    r.post("/:n/cancel", h(async (req, res) => res.json(await tasks.cancel(uid(req), n(req)))));
    return r;
}
