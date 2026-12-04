// POST /api/webhooks/paddle - Paddle Billing notifications.
//
// 1. Read the RAW body (signature is over exact bytes) and verify the
//    Paddle-Signature header with PADDLE_WEBHOOK_SECRET. Unsigned -> 401.
// 2. Translate the event to plain values (lib/billing/paddle.ts).
// 3. Hand them to public.paddle_apply_event() (migration 0015) with the
//    service-role client. That one SQL call dedupes by event_id, ignores
//    out-of-order events, binds the subscription to its user and syncs the
//    profile, atomically.
//
// Response codes drive Paddle's retries: 2xx = done (including duplicates and
// stale events), 4xx/5xx = Paddle retries with backoff. No session is involved:
// /api is outside the middleware matcher, and trust comes from the signature.

import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { PaddleEventError, toApplyEventArgs, verifyPaddleSignature } from "@/lib/billing/paddle";
import { cancelSubscription } from "@/lib/billing/paddleApi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Paddle notifications are a few KB; refuse anything absurd before hashing it. */
const MAX_BODY_BYTES = 1024 * 1024;

export async function POST(req: NextRequest) {
  const secret = process.env.PADDLE_WEBHOOK_SECRET;
  const bindingSecret = process.env.PADDLE_CHECKOUT_BINDING_SECRET;
  if (!secret || !bindingSecret) {
    // Fail closed: without the binding secret every new subscription would
    // land unmatched. Paddle retries, so nothing is lost once it is set.
    console.error("[paddle-webhook] PADDLE_WEBHOOK_SECRET or PADDLE_CHECKOUT_BINDING_SECRET is not set");
    return NextResponse.json({ ok: false }, { status: 500 });
  }

  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    return NextResponse.json({ ok: false }, { status: 413 });
  }

  if (!verifyPaddleSignature(raw, req.headers.get("paddle-signature"), secret)) {
    return NextResponse.json({ ok: false, error: "invalid signature" }, { status: 401 });
  }

  let args;
  try {
    args = toApplyEventArgs(JSON.parse(raw), bindingSecret);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[paddle-webhook] could not map event:", message);
    // Both are non-2xx, so Paddle keeps retrying: 400 = not JSON, 422 = signed
    // but unmappable (e.g. a new price with an unsupported billing cycle) - it
    // goes through on a later retry once the mapping is fixed.
    const status = err instanceof PaddleEventError ? 422 : 400;
    return NextResponse.json({ ok: false }, { status });
  }

  const admin = createAdminClient();
  const { data, error } = await admin.rpc("paddle_apply_event", args);
  if (error) {
    console.error("[paddle-webhook] paddle_apply_event failed:", args.p_event_id, error.message);
    return NextResponse.json({ ok: false }, { status: 500 });
  }

  const outcome = String(data);
  if (outcome === "unmatched" || outcome === "conflict") {
    // Acknowledged, but left unprocessed in billing_events (processed_at null,
    // payload.error says why). A redelivery/replay from Paddle re-runs it, or an
    // admin binds it with admin_reconcile_paddle_event() (migration 0016).
    console.error(
      `[paddle-webhook] ${outcome}: ${args.p_event_type} ${args.p_event_id} subscription=${args.p_subscription_id} customer=${args.p_customer_id}`,
    );
  }

  // A second free trial for the same person (e.g. two checkouts opened at
  // once) is stored trial_blocked and grants nothing. Cancel it at Paddle now,
  // while it is still a trial, so it can never turn into a charge.
  if (outcome === "applied" && args.p_status === "trialing" && args.p_subscription_id) {
    const { data: row } = await admin
      .from("subscriptions")
      .select("trial_blocked")
      .eq("provider", "paddle")
      .eq("provider_subscription_id", args.p_subscription_id)
      .maybeSingle();
    if ((row as { trial_blocked?: boolean } | null)?.trial_blocked) {
      try {
        await cancelSubscription(args.p_subscription_id, "immediately");
        console.warn(`[paddle-webhook] canceled duplicate trial ${args.p_subscription_id}`);
      } catch (err) {
        // Still acknowledged: access is already denied, and the admin panel
        // shows the subscription as a blocked trial to cancel by hand.
        console.error(`[paddle-webhook] could not cancel duplicate trial ${args.p_subscription_id}:`, (err as Error).message);
      }
    }
  }

  return NextResponse.json({ ok: true, outcome });
}
