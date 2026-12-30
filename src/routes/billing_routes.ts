import express, { NextFunction, Request, Response, Router } from "express";
import { BillingService } from "../service/billing/billing_service";

type Handler = (req: Request, res: Response) => Promise<unknown>;

const h = (fn: Handler) => (req: Request, res: Response, _next: NextFunction) => {
    fn(req, res).catch((err: any) => {
        const status = Number(err?.status ?? err?.statusCode) || 500;
        if (status >= 500) console.error("[billing] request failed:", err);
        // Razorpay SDK errors carry { error: { description } }.
        const message = err?.error?.description ?? err?.message ?? "Request failed";
        if (!res.headersSent) res.status(status).json({ message });
    });
};

// /api/billing — behind Firebase auth like the rest of the API.
export function createBillingRouter(billing: BillingService): Router {
    const r = Router();
    const uid = (req: Request) => req.user!.sub;
    r.get("/", h(async (req, res) => res.json(await billing.overview(uid(req), req.user?.email))));
    r.post("/topup", h(async (req, res) => res.json(await billing.startTopup(uid(req), req.user?.email, req.body?.usd))));
    r.post("/verify", h(async (req, res) => res.json(await billing.verifyTopup(uid(req), req.body))));
    r.post("/plan", h(async (req, res) => res.json(await billing.startPlan(uid(req), req.user?.email))));
    r.post("/plan/verify", h(async (req, res) => res.json(await billing.verifyPlan(uid(req), req.body))));
    r.post("/plan/cancel", h(async (req, res) => res.json(await billing.cancelPlan(uid(req)))));
    return r;
}

// /api/billing/webhook — called by Razorpay, so no Firebase auth; the
// signature over the raw body proves it's Razorpay. Mounted before the JSON
// parser so the body arrives untouched.
export function createBillingWebhookRouter(billing: BillingService): Router {
    const r = Router();
    r.post("/", express.raw({ type: "*/*", limit: "1mb" }), h(async (req, res) => {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
        const result = await billing.handleWebhook(raw, req.header("x-razorpay-signature"), req.header("x-razorpay-event-id"));
        res.json({ ok: true, ...result });
    }));
    return r;
}
