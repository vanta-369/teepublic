// POST /api/billing/checkout  { plan: "pro_monthly" | "pro_quarterly" | "pro_yearly" }
//   -> { ok: true, transactionId, withTrial, customerKnown }
//
// Creates the Paddle transaction ON THE SERVER for the signed-in user, so the
// subscription it produces is bound to that user:
//   * the user comes from the session (auth.getUser via requireAccess), never
//     from the request body;
//   * custom_data = { user_id, binding } where binding is an HMAC only this
//     server can make - the webhook ignores any user_id without it;
//   * the trial price is chosen here, from get_my_trial_eligibility() (one
//     trial per person, migration 0016) - the browser cannot ask for one;
//   * a user who already has a live Paddle subscription (trialing, active,
//     past due or paused) is refused, so nobody is billed twice.
//
// The Subscription page then opens Paddle.js: Paddle.Checkout.open({ transactionId }).

import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireAccess } from "@/lib/access";
import { PAID_PLANS, priceIdFor, signCheckoutBinding, type PaidPlan } from "@/lib/billing/paddle";
import { PaddleApiError, paddleRequest } from "@/lib/billing/paddleApi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LIVE_PADDLE_STATUSES = ["trialing", "active", "past_due", "paused"];

export async function POST(req: NextRequest) {
  const bindingSecret = process.env.PADDLE_CHECKOUT_BINDING_SECRET;
  if (!process.env.PADDLE_API_KEY || !bindingSecret) {
    console.error("[checkout] PADDLE_API_KEY or PADDLE_CHECKOUT_BINDING_SECRET is not set");
    return NextResponse.json({ ok: false, error: "checkout_unavailable" }, { status: 503 });
  }

  const body = (await req.json().catch(() => null)) as { plan?: unknown } | null;
  const plan = body?.plan;
  if (typeof plan !== "string" || !(PAID_PLANS as readonly string[]).includes(plan)) {
    return NextResponse.json({ ok: false, error: "invalid_plan" }, { status: 400 });
  }

  const supabase = await createClient();
  // Signed in, verified, approved, not suspended/rejected. 'expired' may buy.
  const gate = await requireAccess(supabase, { allow: ["trialing", "active", "expired"] });
  if ("response" in gate) return gate.response;
  const { access } = gate;

  // The caller's own Paddle rows (filter by user explicitly: RLS also lets
  // admins read everyone's rows).
  const { data: rows, error: rowsError } = await supabase
    .from("subscriptions")
    .select("status, provider_customer_id, created_at")
    .eq("user_id", access.user_id)
    .eq("provider", "paddle")
    .order("created_at", { ascending: false });
  if (rowsError) {
    return NextResponse.json({ ok: false, error: "checkout_failed" }, { status: 500 });
  }
  const paddleRows = (rows ?? []) as { status: string; provider_customer_id: string | null }[];

  if (paddleRows.some((r) => LIVE_PADDLE_STATUSES.includes(r.status))) {
    return NextResponse.json({ ok: false, error: "already_subscribed" }, { status: 409 });
  }

  const { data: eligible } = await supabase.rpc("get_my_trial_eligibility");
  const price = priceIdFor(plan as PaidPlan, eligible === true);
  if (!price) {
    console.error(`[checkout] no Paddle price configured for ${plan}`);
    return NextResponse.json({ ok: false, error: "checkout_unavailable" }, { status: 503 });
  }

  // Reuse the Paddle customer from an earlier subscription, so the
  // customer -> user link (and the per-customer trial check) stays intact.
  const customerId = paddleRows.find((r) => r.provider_customer_id)?.provider_customer_id ?? null;

  try {
    const txn = await paddleRequest<{ id?: string }>("POST", "/transactions", {
      items: [{ price_id: price.priceId, quantity: 1 }],
      custom_data: {
        user_id: access.user_id,
        binding: signCheckoutBinding(access.user_id, bindingSecret),
      },
      ...(customerId ? { customer_id: customerId } : {}),
    });
    if (!txn?.id) throw new PaddleApiError(502, "no transaction id");
    return NextResponse.json({
      ok: true,
      transactionId: txn.id,
      withTrial: price.withTrial,
      customerKnown: !!customerId,
    });
  } catch (err) {
    console.error("[checkout] Paddle create transaction failed:", (err as Error).message);
    return NextResponse.json({ ok: false, error: "checkout_failed" }, { status: 502 });
  }
}
