import { Request, Response, Router } from "express";
import { PrivacyError, PrivacyService } from "../core/privacy/privacy_service";

// /api/privacy — the privacy router's settings for the signed-in user.
//   GET  /          settings, the detectors and the local models available
//   PUT  /          { mode, localProvider, offDetectors, customTerms }
//   POST /preview   { text, settings? } → what a cloud model would see
export function createPrivacyRouter(privacy: PrivacyService): Router {
    const r = Router();
    const uid = (req: Request) => req.user!.sub;
    const h = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
        fn(req, res).catch((err: any) => {
            const status = err instanceof PrivacyError ? err.status : Number(err?.status) || 500;
            if (status >= 500) console.error("[privacy] request failed:", err);
            if (!res.headersSent) res.status(status).json({ message: status >= 500 ? "Something went wrong" : err.message });
        });
    };
    r.get("/", h(async (req, res) => res.json(await privacy.overview(uid(req)))));
    r.put("/", h(async (req, res) => res.json(await privacy.save(uid(req), req.body))));
    r.post("/preview", h(async (req, res) => res.json(await privacy.preview(uid(req), req.body?.text, req.body?.settings))));
    return r;
}
