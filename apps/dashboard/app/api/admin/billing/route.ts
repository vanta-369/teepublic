// /api/admin/billing - admin view of, and control over, a user's Paddle billing.
//
//   GET  ?summary=paddle -> for the user table: each user's current Paddle
//                         subscription with Paddle's own trial end and next
//                         billing date (one batched API call).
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
  getPrice,
  getSubscription,
  listSubscriptionTransactions,
  listSubscriptionsByIds,
  paddleConfigured,
  pauseSubscription,
  removeScheduledChange,
  resumeSubscription,
  setTrialEnd,
} from "@/lib/billing/paddleApi";
import { planFromBillingCycle, type PaidPlan } from "@/lib/billing/paddle";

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

// ── GET ?check=config: is production billing wired up? ──────────────────────
// Reports PRESENCE of each server variable (never a value or a prefix beyond
// "live"/"sandbox"), and validates every configured price id against the
// Paddle API with the configured key: exists, active, right billing cycle,
// trial period only on the *_TRIAL prices. A failing price lookup also
// reveals a wrong key, a sandbox/live mix-up, or a key without price access.
const PRICE_ENV: { plan: PaidPlan; key: string; trial: boolean }[] = [
  { plan: "pro_monthly", key: "PADDLE_PRICE_MONTHLY", trial: false },
  { plan: "pro_monthly", key: "PADDLE_PRICE_MONTHLY_TRIAL", trial: true },
  { plan: "pro_quarterly", key: "PADDLE_PRICE_QUARTERLY", trial: false },
  { plan: "pro_quarterly", key: "PADDLE_PRICE_QUARTERLY_TRIAL", trial: true },
  { plan: "pro_yearly", key: "PADDLE_PRICE_YEARLY", trial: false },
  { plan: "pro_yearly", key: "PADDLE_PRICE_YEARLY_TRIAL", trial: true },
];

async function configCheck() {
  const env = process.env;
  const environment = env.PADDLE_ENVIRONMENT === "sandbox" ? "sandbox" : "live";
  const apiKey = env.PADDLE_API_KEY ?? "";
  const token = env.PADDLE_CLIENT_TOKEN ?? "";

  const vars = {
    PADDLE_API_KEY: !!apiKey,
    PADDLE_WEBHOOK_SECRET: !!env.PADDLE_WEBHOOK_SECRET,
    PADDLE_CHECKOUT_BINDING_SECRET: !!env.PADDLE_CHECKOUT_BINDING_SECRET,
    PADDLE_CLIENT_TOKEN: !!token,
    PADDLE_ENVIRONMENT: env.PADDLE_ENVIRONMENT ? environment : "unset (treated as live)",
    SUPABASE_SERVICE_ROLE_KEY: !!env.SUPABASE_SERVICE_ROLE_KEY,
  };
  // Paddle key/token prefixes say which environment they belong to.
  const apiKeyEnvironment = !apiKey ? null : apiKey.includes("_sdbx_") ? "sandbox" : apiKey.includes("_live_") ? "live" : "unknown";
  const clientTokenEnvironment = !token ? null : token.startsWith("test_") ? "sandbox" : token.startsWith("live_") ? "live" : "unknown";

  const prices = await Promise.all(
    PRICE_ENV.map(async ({ plan, key, trial }) => {
      const id = env[key];
      if (!id) return { key, plan, trial, set: false };
      if (!apiKey) return { key, plan, trial, set: true, ok: false, error: "PADDLE_API_KEY missing" };
      try {
        const p = await getPrice(id);
        const cycleOk = planFromBillingCycle(p.billing_cycle) === plan;
        const trialOk = trial ? !!p.trial_period : !p.trial_period;
        return {
          key, plan, trial, set: true,
          ok: p.status === "active" && cycleOk && trialOk,
          status: p.status,
          billing_cycle: p.billing_cycle,
          trial_period: p.trial_period,
          problems: [
            p.status !== "active" ? "price is not active" : null,
            !cycleOk ? `billing cycle doesn't match ${plan}` : null,
            !trialOk ? (trial ? "no trial period on the trial price" : "the non-trial price has a trial period") : null,
          ].filter(Boolean),
        };
      } catch (err) {
        return { key, plan, trial, set: true, ok: false, error: (err as Error).message };
      }
    }),
  );

  const problems: string[] = [];
  for (const [k, v] of Object.entries(vars)) if (v === false) problems.push(`${k} is not set in this deployment`);
  if (apiKeyEnvironment && apiKeyEnvironment !== environment) problems.push(`PADDLE_API_KEY looks like a ${apiKeyEnvironment} key but PADDLE_ENVIRONMENT is ${environment}`);
  if (clientTokenEnvironment && clientTokenEnvironment !== environment) problems.push(`PADDLE_CLIENT_TOKEN looks like a ${clientTokenEnvironment} token but PADDLE_ENVIRONMENT is ${environment}`);
  for (const p of prices) {
    if (!p.set && !p.trial) problems.push(`${p.key} is not set`);
    if (p.set && p.ok === false) problems.push(`${p.key}: ${"error" in p && p.error ? p.error : (p as { problems?: string[] }).problems?.join(", ")}`);
  }

  return { ok: problems.length === 0, environment, vars, apiKeyEnvironment, clientTokenEnvironment, prices, problems };
}

// ── GET ?summary=paddle: trial end + next billing for the user table ───────
// Picks each user's current Paddle subscription the same way admin_list_users()
// does, then reads its timestamps LIVE from Paddle, so a change made in the
// Billing panel shows as soon as Paddle accepts it (before its webhook lands).
// If Paddle can't be reached, falls back to our webhook-mirrored row.
interface PaddleSummary {
  subscription_id: string;
  status: string;
  trial_ends_at: string | null;
  next_billed_at: string | null;
  period_ends_at: string | null;
  scheduled_change: string | null;
  source: "paddle" | "database";
}

async function paddleSummary(supabase: Awaited<ReturnType<typeof createClient>>) {
  const { data: rows, error } = await supabase
    .from("subscriptions")
    .select("user_id, provider_subscription_id, status, trial_end, current_period_end, cancel_at_period_end, last_event_at, created_at")
    .eq("provider", "paddle")
    .not("provider_subscription_id", "is", null);
  if (error) throw new Error(error.message);

  type Row = {
    user_id: string;
    provider_subscription_id: string;
    status: string;
    trial_end: string | null;
    current_period_end: string | null;
    cancel_at_period_end: boolean | null;
    last_event_at: string | null;
    created_at: string;
  };
  const rank = (r: Row) => [r.status !== "canceled" ? 1 : 0, Date.parse(r.last_event_at ?? "") || 0, Date.parse(r.created_at) || 0];
  const better = (a: Row, b: Row) => {
    const [x, y] = [rank(a), rank(b)];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i];
    return false;
  };
  const current = new Map<string, Row>();
  for (const r of (rows ?? []) as Row[]) {
    const prev = current.get(r.user_id);
    if (!prev || better(r, prev)) current.set(r.user_id, r);
  }

  const out: Record<string, PaddleSummary> = {};
  for (const [user, r] of current) {
    out[user] = {
      subscription_id: r.provider_subscription_id,
      status: r.status,
      trial_ends_at: r.status === "trialing" ? r.trial_end ?? r.current_period_end : null,
      next_billed_at: r.status === "trialing" || (r.status === "active" && !r.cancel_at_period_end) ? r.current_period_end : null,
      period_ends_at: r.current_period_end,
      scheduled_change: r.cancel_at_period_end ? "cancel" : null,
      source: "database",
    };
  }

  // Only subscriptions that can still bill are worth a live look.
  const liveIds = [...current.values()].filter((r) => r.status !== "canceled").map((r) => r.provider_subscription_id);
  let paddleError: string | null = null;
  if (liveIds.length && paddleConfigured()) {
    try {
      const subs = await listSubscriptionsByIds(liveIds);
      const byId = new Map(subs.map((s) => [s.id, s]));
      for (const [user, r] of current) {
        const s = byId.get(r.provider_subscription_id);
        if (!s) continue;
        const trialEnd =
          s.items?.find((i) => i.trial_dates?.ends_at)?.trial_dates?.ends_at ??
          (s.status === "trialing" ? s.current_billing_period?.ends_at ?? null : null);
        out[user] = {
          subscription_id: s.id,
          status: s.status,
          trial_ends_at: s.status === "trialing" ? trialEnd : null,
          next_billed_at: s.next_billed_at,
          period_ends_at: s.current_billing_period?.ends_at ?? null,
          scheduled_change: s.scheduled_change?.action ?? null,
          source: "paddle",
        };
      }
    } catch (err) {
      paddleError = (err as Error).message;
    }
  }
  return { subscriptions: out, paddleError };
}

export async function GET(req: NextRequest) {
  const ctx = await adminClient();
  if ("response" in ctx) return ctx.response;
  if (req.nextUrl.searchParams.get("check") === "config") {
    return NextResponse.json({ ok: true, config: await configCheck() });
  }
  if (req.nextUrl.searchParams.get("summary") === "paddle") {
    try {
      return NextResponse.json({ ok: true, ...(await paddleSummary(ctx.supabase)) });
    } catch (err) {
      return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 500 });
    }
  }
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
    | { user?: unknown; subscription?: unknown; action?: unknown; until?: unknown; audit?: unknown }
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

  // Optional context from the "Manage days" modal, kept in the audit entry.
  // Whitelisted shape only; it never changes what is sent to Paddle.
  const rawAudit = (body?.audit ?? null) as { op?: unknown; days?: unknown; from?: unknown; reason?: unknown } | null;
  const audit: Record<string, unknown> = {};
  if (rawAudit && typeof rawAudit === "object") {
    if (typeof rawAudit.op === "string" && /^[a-z_]{1,20}$/.test(rawAudit.op)) audit.op = rawAudit.op;
    if (typeof rawAudit.days === "number" && Number.isFinite(rawAudit.days) && Math.abs(rawAudit.days) <= 3650) audit.days = rawAudit.days;
    if (typeof rawAudit.from === "string" && !Number.isNaN(Date.parse(rawAudit.from))) audit.from = new Date(rawAudit.from).toISOString();
    if (typeof rawAudit.reason === "string") audit.reason = rawAudit.reason.slice(0, 200);
  }

  try {
    let until: Date | null = null;
    let before: string | null = null;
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
        before = live.next_billed_at;
        await setTrialEnd(subscription, until);
        break;
      }
    }

    await ctx.supabase.rpc("admin_log_billing_action", {
      target: user,
      p_action: action,
      p_details: {
        subscription_id: subscription,
        ...(until ? { until: until.toISOString() } : {}),
        ...(before ? { before } : {}),
        ...(Object.keys(audit).length ? { context: audit } : {}),
      },
    });

    return NextResponse.json({ ok: true, pending: "Paddle accepted the change; status updates when its webhook arrives." });
  } catch (err) {
    const status = err instanceof PaddleApiError ? (err.status >= 500 ? 502 : err.status) : 500;
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status });
  }
}
