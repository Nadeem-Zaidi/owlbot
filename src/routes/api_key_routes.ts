import { Request, Response, Router } from "express";
import { ApiKeyError, ApiKeyService } from "../core/api_keys/api_key_service";

// /api/api-keys — the signed-in user's developer API keys (Developer API page).
//   GET /  ·  POST / { name }  ·  PUT /:id { name?, disabled? }  ·  DELETE /:id
export function createApiKeyRouter(keys: ApiKeyService): Router {
    const r = Router();
    const uid = (req: Request) => req.user!.sub;
    const h = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
        fn(req, res).catch((err: any) => {
            const status = err instanceof ApiKeyError ? err.status : 500;
            if (status >= 500) console.error("[api-keys] request failed:", err);
            if (!res.headersSent) res.status(status).json({ message: status >= 500 ? "Something went wrong" : err.message });
        });
    };
    const id = (req: Request) => String(req.params.id);
    r.get("/", h(async (req, res) => res.json({ keys: await keys.list(uid(req)) })));
    r.post("/", h(async (req, res) => res.status(201).json(await keys.create(uid(req), req.body))));
    r.put("/:id", h(async (req, res) => res.json(await keys.update(uid(req), id(req), req.body))));
    r.delete("/:id", h(async (req, res) => { await keys.delete(uid(req), id(req)); res.status(204).send(); }));
    return r;
}
