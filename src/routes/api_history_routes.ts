import { Request, Response, Router } from "express";
import { ApiHistory, EXPORT_TYPES, exportFormat, HistoryError, parseFilters, toMarkdown } from "../service/api_history";

// History of SDK conversations. The same routes are mounted twice:
//   /api/sdk/conversations   with an sk-gluon key (the SDK)
//   /api/sdk-history         signed in (the Developer API page)
// Both scope everything to req.user.sub: the key's owner or the signed-in user.
//   GET    /                    a page: ?limit&cursor&agent&api_key&since&until
//   GET    /export              everything matching, as a file: ?format=json|jsonl|csv|md (+ the filters)
//   GET    /:id                 one conversation with its messages (?tools=true adds tool steps)
//   GET    /:id/export          one conversation as a file: ?format=md|json
//   DELETE /:id                 delete it

const bool = (v: unknown) => v === "true" || v === "1";
const stamp = () => new Date().toISOString().slice(0, 10);

const fail = (res: Response, err: any) => {
    const status = Number(err?.status ?? err?.statusCode) || 500;
    if (status >= 500) console.error("[api-history] request failed:", err);
    const message = err instanceof HistoryError || status < 500 ? String(err?.message ?? "Request failed") : "Something went wrong. Please try again.";
    if (!res.headersSent) res.status(status).json({ error: { message, code: status === 404 ? "conversation_not_found" : status >= 500 ? "server_error" : "bad_request" }, message });
    else res.end();
};

const h = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
    fn(req, res).catch((err) => fail(res, err));
};

const attachment = (res: Response, filename: string, format: keyof typeof EXPORT_TYPES) => {
    res.setHeader("Content-Type", EXPORT_TYPES[format].mime);
    res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/[^\w.-]/g, "_")}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
};

export function createApiHistoryRouter(history: ApiHistory): Router {
    const r = Router();
    const uid = (req: Request) => (req as any).user!.sub as string;

    r.get("/", h(async (req, res) => {
        res.json(await history.list(uid(req), { ...parseFilters(req.query), limit: Number(req.query.limit) || undefined, cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined }));
    }));

    r.get("/export", h(async (req, res) => {
        const format = exportFormat(req.query.format);
        const filters = parseFilters(req.query);
        const userId = uid(req);
        // Check the first page before the headers go out, so errors stay JSON.
        await history.list(userId, { ...filters, limit: 1 });
        attachment(res, `gluon-sdk-history-${stamp()}.${EXPORT_TYPES[format].ext}`, format);
        let closed = false;
        res.on("close", () => { closed = true; });
        await history.export(userId, format, filters, (chunk) => { if (!closed) res.write(chunk); }, bool(req.query.tools));
        res.end();
    }));

    r.get("/:id", h(async (req, res) => {
        res.json(await history.get(uid(req), String(req.params.id), bool(req.query.tools)));
    }));

    r.get("/:id/export", h(async (req, res) => {
        const format = exportFormat(req.query.format ?? "md");
        if (format !== "md" && format !== "json") throw new HistoryError("One conversation exports as md or json.");
        const c = await history.get(uid(req), String(req.params.id), bool(req.query.tools));
        const name = `${(c.title || "conversation").slice(0, 40)}-${c.id.slice(0, 8)}.${EXPORT_TYPES[format].ext}`;
        attachment(res, name, format);
        res.send(format === "md" ? toMarkdown(c) : JSON.stringify(c, null, 2));
    }));

    r.delete("/:id", h(async (req, res) => {
        await history.delete(uid(req), String(req.params.id));
        res.status(204).send();
    }));

    return r;
}
