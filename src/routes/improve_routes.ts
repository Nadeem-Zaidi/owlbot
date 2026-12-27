import { Request, Response, Router } from "express";
import { ImproveError, ImproveService } from "../core/improve/improve_service";

// /api/improve — self-improving agents, for the signed-in user.
//   POST   /feedback                     👍/👎 on an agent's answer { sessionId, rating, question, answer, comment? }
//   GET    /agents/:id                   feedback, test cases, proposals, auto-improve
//   PUT    /agents/:id                   { autoImprove }
//   POST   /agents/:id/cases             { input, expectation }
//   PUT    /cases/:id  · DELETE /cases/:id
//   POST   /agents/:id/run               start an improvement run now
//   POST   /improvements/:id/approve | /reject | /undo
export function createImproveRouter(improve: ImproveService): Router {
    const r = Router();
    const uid = (req: Request) => req.user!.sub;
    const h = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
        fn(req, res).catch((err: any) => {
            const status = err instanceof ImproveError ? err.status : Number(err?.status) || 500;
            if (status >= 500) console.error("[improve] request failed:", err);
            if (!res.headersSent) res.status(status).json({ message: status >= 500 ? "Something went wrong" : err.message });
        });
    };
    const id = (req: Request) => String(req.params.id);
    r.post("/feedback", h(async (req, res) => res.status(201).json(await improve.feedback(uid(req), req.body))));
    r.get("/agents/:id", h(async (req, res) => res.json(await improve.overview(uid(req), id(req)))));
    r.put("/agents/:id", h(async (req, res) => res.json(await improve.setAutoImprove(uid(req), id(req), req.body?.autoImprove))));
    r.post("/agents/:id/cases", h(async (req, res) => res.status(201).json(await improve.addCase(uid(req), id(req), req.body))));
    r.put("/cases/:id", h(async (req, res) => res.json(await improve.updateCase(uid(req), id(req), req.body))));
    r.delete("/cases/:id", h(async (req, res) => { await improve.deleteCase(uid(req), id(req)); res.status(204).send(); }));
    r.post("/agents/:id/run", h(async (req, res) => res.status(202).json(await improve.start(uid(req), id(req)))));
    for (const action of ["approve", "reject", "undo"] as const) {
        r.post(`/improvements/:id/${action}`, h(async (req, res) => res.json(await improve.decide(uid(req), id(req), action))));
    }
    return r;
}
