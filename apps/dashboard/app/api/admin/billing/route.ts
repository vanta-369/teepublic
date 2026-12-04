// /api/admin/billing - admin view of, and control over, a user's Paddle billing.
//
//   GET  ?user=<uuid>  -> the user's subscription rows (Paddle + manual) and,
//                         for Paddle ones, live status + recent transactions
//                         straight from Paddle's API.
//   POST { user, subscription, action, until? } -> one Paddle action:
//         cancel_at_period_end | cancel_now | pause | resume |
//         undo_scheduled_change | set_trial_end
//
// Admin-only: the caller's own session must resolve is_admin (get_my_access),
// and every read/audit runs with the ADMIN's JWT, so RLS + is_admin() apply.
// The action targets a subscription only after checking it belongs to `user`.
// Nothing here writes billing state to the database: Paddle confirms each
// change by webhook and paddle_apply_event() records it. Manual access
// (free / complimentary) is managed by the admin_* RPCs directly, not here.

import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireAccess } from "@/lib/access";
import {
  PaddleApiError,
  cancelSubscription,
  getSubscription,
  listSubscriptionTransactions,
  paddleConfigured,
  pauseSubscription,
  removeScheduledChange,
  resumeSubscription,
  setTrialEnd,
} from "@/lib/billing/paddleApi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = [
  "cancel_at_period_end",
  "cancel_now",
  "pause",
  "resume",
  "undo_scheduled_change",
  "set_trial_end",
] as const;
type Action = (typeof ACTIONS)[number];

async function adminClient() {
  const supabase = await createClient();
  const gate = await requireAccess(supabase);
  if ("response" in gate) return { response: gate.response };
  if (!gate.access.is_admin) {
    return { response: NextResponse.json({ ok: false, error: "admin_only" }, { status: 403 }) };
  }
  return { supabase };
}

const SUB_COLUMNS =
  "id, provider, provider_subscription_id, provider_customer_id, plan, status, current_period_start, current_period_end, cancel_at_period_end, canceled_at, trial_end, trial_blocked, last_event_at, metadata, created_at";

export async function GET(req: NextRequest) {
  const ctx = await adminClient();
  if ("response" in ctx) return ctx.response;
  const user = req.nextUrl.searchParams.get("user");
  if (!user || !UUID_RE.test(user)) {
    return NextResponse.json({ ok: false, error: "invalid_user" }, { status: 400 });
  }

  const { data: rows, error } = await ctx.supabase
    .from("subscriptions")
    .select(SUB_COLUMNS)
    .eq("user_id", user)
    .order("created_at", { ascending: false });
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

  const subscriptions = (rows ?? []) as Array<Record<string, unknown>>;
  const live: Record<string, unknown> = {};
  if (paddleConfigured()) {
    // Live view of the newest few Paddle subscriptions.
    const ids = subscriptions
      .filter((s) => s.provider === "paddle" && typeof s.provider_subscription_id === "string")
      .slice(0, 3)
      .map((s) => s.provider_subscription_id as string);
    await Promise.all(
      ids.map(async (id) => {
        try {
          const [sub, transactions] = await Promise.all([getSubscription(id), listSubscriptionTransactions(id, 10)]);
          live[id] = {
            status: sub.status,
            next_billed_at: sub.next_billed_at,
            current_billing_period: sub.current_billing_period,
            scheduled_change: sub.scheduled_change,
            paused_at: sub.paused_at,
            canceled_at: sub.canceled_at,
            transactions: (transactions ?? []).map((t) => ({
              id: t.id,
              status: t.status,
              origin: t.origin,
              billed_at: t.billed_at,
              created_at: t.created_at,
              currency: t.currency_code,
              total: t.details?.totals?.grand_total ?? t.details?.totals?.total ?? null,
            })),
          };
        } catch (err) {
          live[id] = { error: (err as Error).message };
        }
      }),
    );
  }

  return NextResponse.json({ ok: true, paddleConfigured: paddleConfigured(), subscriptions, live });
}

export async function POST(req: NextRequest) {
  const ctx = await adminClient();
  if ("response" in ctx) return ctx.response;

  const body = (await req.json().catch(() => null)) as
    | { user?: unknown; subscription?: unknown; action?: unknown; until?: unknown }
    | null;
  const user = typeof body?.user === "string" && UUID_RE.test(body.user) ? body.user : null;
  const subscription = typeof body?.subscription === "string" ? body.subscription : null;
  const action = (ACTIONS as readonly string[]).includes(String(body?.action)) ? (body!.action as Action) : null;
  if (!user || !subscription || !action) {
    return NextResponse.json({ ok: false, error: "invalid_request" }, { status: 400 });
  }

  // The subscription must be a Paddle subscription of THIS user.
  const { data: row } = await ctx.supabase
    .from("subscriptions")
    .select("id")
    .eq("user_id", user)
    .eq("provider", "paddle")
    .eq("provider_subscription_id", subscription)
    .maybeSingle();
  if (!row) {
    return NextResponse.json({ ok: false, error: "subscription_not_found" }, { status: 404 });
  }

  try {
    let until: Date | null = null;
    switch (action) {
      case "cancel_at_period_end":
        await cancelSubscription(subscription, "next_billing_period");
        break;
      case "cancel_now":
        await cancelSubscription(subscription, "immediately");
        break;
      case "pause":
        await pauseSubscription(subscription);
        break;
      case "resume":
        await resumeSubscription(subscription);
        break;
      case "undo_scheduled_change":
        await removeScheduledChange(subscription);
        break;
      case "set_trial_end": {
        until = typeof body?.until === "string" ? new Date(body.until) : null;
        if (!until || Number.isNaN(until.getTime()) || until.getTime() <= Date.now()) {
          return NextResponse.json({ ok: false, error: "trial end must be a future date" }, { status: 400 });
        }
        const live = await getSubscription(subscription);
        if (live.status !== "trialing") {
          return NextResponse.json({ ok: false, error: "subscription is not trialing" }, { status: 409 });
        }
        await setTrialEnd(subscription, until);
        break;
      }
    }

    await ctx.supabase.rpc("admin_log_billing_action", {
      target: user,
      p_action: action,
      p_details: { subscription_id: subscription, ...(until ? { until: until.toISOString() } : {}) },
    });

    return NextResponse.json({ ok: true, pending: "Paddle accepted the change; status updates when its webhook arrives." });
  } catch (err) {
    const status = err instanceof PaddleApiError ? (err.status >= 500 ? 502 : err.status) : 500;
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status });
  }
}
