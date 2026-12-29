// How Owl Bot charges: prepaid credit in US dollars.
//  - Users add credit in packs ($5, $10, $20 by default) through Razorpay.
//  - Every request takes what it really cost off the balance (the stored
//    cost_usd of its usage rows), plus an optional markup.
//  - A platform fee ($2 by default) is taken from the balance once in each
//    calendar month (UTC) the account is used, starting with the first top-up.
// Every number can be overridden from .env, so pricing changes need no code.

export type PaymentCurrency = "INR" | "USD";

export type BillingConfig = {
    platformFeeUsd: number;
    packsUsd: number[];
    currency: PaymentCurrency;
    usdInr: number;          // exchange rate used when charging in INR
    markupPct: number;       // added to model cost; 0 = charge cost price
    welcomeUsd: number;      // free credit for a new account (no fee until the first top-up)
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
        platformFeeUsd: num("BILLING_PLATFORM_FEE_USD", 2),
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

// The calendar month a fee belongs to, e.g. "2027-01".
export const feePeriod = (d = new Date()) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;

export const roundUsd = (n: number) => Math.round(n * 1e6) / 1e6;
