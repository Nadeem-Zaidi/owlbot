// Creates the monthly Gluon plan in your Razorpay account, once, and
// prints its id for RAZORPAY_PLAN_ID in .env.
//   npm run billing:create-plan
// The amount is BILLING_PLAN_USD (default $2) in BILLING_CURRENCY (INR by
// default, converted at BILLING_USD_INR). Razorpay plans can't be edited:
// to change the price, run this again and switch RAZORPAY_PLAN_ID (people
// already on the old plan keep paying the old price until they restart).
import "dotenv/config";
import Razorpay from "razorpay";
import { billingConfig, chargeFor } from "../src/service/billing/billing_config";

async function main() {
    const keyId = process.env.RAZORPAY_KEY_ID, keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) throw new Error("Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env first.");
    const cfg = billingConfig();
    const amount = chargeFor(cfg.planUsd, cfg);
    const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
    const plan = await razorpay.plans.create({
        period: "monthly",
        interval: 1,
        item: { name: "Gluon plan", amount, currency: cfg.currency, description: `Gluon — $${cfg.planUsd.toFixed(2)} a month` },
        notes: { plan: "platform", usd: String(cfg.planUsd) },
    });
    console.log(`Created ${plan.id}: ${cfg.currency} ${(amount / 100).toFixed(2)} a month.`);
    console.log(`Add to .env:  RAZORPAY_PLAN_ID=${plan.id}`);
}

main().catch((e) => { console.error(e?.error?.description ?? e?.message ?? e); process.exit(1); });
