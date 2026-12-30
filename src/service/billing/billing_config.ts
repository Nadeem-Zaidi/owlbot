// How Gluon charges — two separate things, so neither is confusing:
//  - The plan: $2 a month (by default), a Razorpay subscription that renews
//    itself (card or UPI autopay). It keeps Gluon open for the user.
//  - Credit: prepaid US dollars, added in packs ($5, $10, $20 by default).
//    Only messages use it: each request takes what it really cost (the stored
//    cost_usd of its usage rows), plus an optional markup. $5 added = $5.
// Every number can be overridden from .env, so pricing changes need no code.

export type PaymentCurrency = "INR" | "USD";

export type BillingConfig = {
    planUsd: number;             // the monthly plan's price (shown; Razorpay's plan sets what's charged)
    razorpayPlanId: string | null;
    packsUsd: number[];
    currency: PaymentCurrency;
    usdInr: number;          // exchange rate used when charging in INR
    markupPct: number;       // added to model cost; 0 = charge cost price
    welcomeUsd: number;      // free credit for a new account
    lowBalanceUsd: number;   // below this the app warns
};

const num = (name: string, fallback: number) => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const v = Number(raw);
    return Number.isFinite(v) && v >= 0 ? v : fallback;
};

const packs = (raw: string | undefined): number[] => {
    const list = (raw ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 1 && n <= 1000);
    return list.length ? [...new Set(list)].sort((a, b) => a - b) : [5, 10, 20];
};

export function billingConfig(): BillingConfig {
    return {
        planUsd: num("BILLING_PLAN_USD", 2),
        razorpayPlanId: process.env.RAZORPAY_PLAN_ID?.trim() || null,
        packsUsd: packs(process.env.BILLING_TOPUP_PACKS_USD),
        currency: process.env.BILLING_CURRENCY?.trim().toUpperCase() === "USD" ? "USD" : "INR",
        usdInr: num("BILLING_USD_INR", 86) || 86,
        markupPct: num("BILLING_USAGE_MARKUP_PCT", 0),
        welcomeUsd: num("BILLING_WELCOME_CREDIT_USD", 0),
        lowBalanceUsd: num("BILLING_LOW_BALANCE_USD", 1),
    };
}

// What Razorpay charges for `usd` of credit, in the currency's smallest unit (paise or cents).
export const chargeFor = (usd: number, cfg: BillingConfig) =>
    Math.round(usd * (cfg.currency === "INR" ? cfg.usdInr : 1) * 100);

export const roundUsd = (n: number) => Math.round(n * 1e6) / 1e6;
