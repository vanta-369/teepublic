// Paddle Billing webhook helpers. SERVER-ONLY (node:crypto).
//
// Two pure pieces, kept apart from the route so the tests can pin them:
//   1. verifyPaddleSignature() - HMAC-SHA256 over `${ts}:${rawBody}` with the
//      notification destination's secret key, compared in constant time.
//   2. toApplyEventArgs() - translates a verified Paddle event into the plain
//      arguments of the SQL function paddle_apply_event() (migration 0015).
//      Only ids, a status, a plan and timestamps cross over; Paddle's raw
//      payload (customer details, addresses, line items) is never stored.
//
// Access is NOT decided here. compute_access() in the database reads the
// subscription rows this produces; middleware, requireAccess() and the
// extension all go through it.

import { createHmac, timingSafeEqual } from "node:crypto";

/** Paddle signs `ts` in seconds. Its SDKs allow 5s; we allow clock skew. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * Verify a `Paddle-Signature` header (`ts=1671552777;h1=<hex>[;h1=<hex>]`).
 * Several h1 values appear while a secret is being rotated; any match passes.
 * `rawBody` MUST be the exact bytes received - never re-serialised JSON.
 */
export function verifyPaddleSignature(
  rawBody: string,
  header: string | null | undefined,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  toleranceSeconds: number = SIGNATURE_TOLERANCE_SECONDS,
): boolean {
  if (!header || !secret) return false;

  let ts: string | null = null;
  const signatures: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "ts") ts = value;
    else if (key === "h1") signatures.push(value);
  }
  if (!ts || !/^\d+$/.test(ts) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - Number(ts)) > toleranceSeconds) return false;

  const expected = new Uint8Array(createHmac("sha256", secret).update(`${ts}:${rawBody}`, "utf8").digest());
  return signatures.some((sig) => {
    if (!/^[0-9a-f]+$/i.test(sig) || sig.length !== expected.length * 2) return false;
    return timingSafeEqual(new Uint8Array(Buffer.from(sig, "hex")), expected);
  });
}

// ── Checkout binding ────────────────────────────────────────────────────────
//
// custom_data travels through the browser (Paddle.js), so a bare user_id in it
// proves nothing. The checkout route (app/api/billing/checkout) creates the
// Paddle transaction on the server for the SIGNED-IN user and puts
// { user_id, binding } in custom_data, where binding = HMAC(secret, user_id).
// The webhook trusts user_id only if the binding verifies; without the server
// secret nobody can produce one for another account.

const BINDING_VERSION = "v1";

function bindingMac(userId: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`higgstee-checkout-binding:${BINDING_VERSION}:${userId.toLowerCase()}`, "utf8")
    .digest("hex");
}

/** The `binding` value to put in custom_data next to `user_id`. */
export function signCheckoutBinding(userId: string, secret: string): string {
  if (!secret) throw new Error("checkout binding secret is not set");
  return `${BINDING_VERSION}.${bindingMac(userId, secret)}`;
}

/** custom_data.user_id if, and only if, its binding verifies. */
export function verifiedUserIdFrom(customData: unknown, secret: string): string | null {
  if (!secret) return null;
  const cd = obj(customData);
  const userId = str(cd?.user_id);
  const binding = str(cd?.binding);
  if (!userId || !binding || !UUID_RE.test(userId)) return null;
  const [version, mac] = binding.split(".");
  if (version !== BINDING_VERSION || !mac || !/^[0-9a-f]{64}$/i.test(mac)) return null;
  const expected = new Uint8Array(Buffer.from(bindingMac(userId, secret), "hex"));
  const given = new Uint8Array(Buffer.from(mac, "hex"));
  return timingSafeEqual(given, expected) ? userId.toLowerCase() : null;
}

// ── Event translation ───────────────────────────────────────────────────────

export type PaidPlan = "pro_monthly" | "pro_quarterly" | "pro_yearly";
export type SubscriptionStatus = "trialing" | "active" | "past_due" | "canceled" | "paused";

/** Arguments of public.paddle_apply_event() - names match the SQL exactly. */
export interface ApplyEventArgs {
  p_event_id: string;
  p_event_type: string;
  p_occurred_at: string;
  p_subscription_id: string | null;
  p_customer_id: string | null;
  p_user_id: string | null;
  p_price_id: string | null;
  p_plan: PaidPlan | null;
  p_status: SubscriptionStatus | null;
  p_period_start: string | null;
  p_period_end: string | null;
  p_trial_end: string | null;
  p_cancel_at_period_end: boolean;
  p_canceled_at: string | null;
}

/** The webhook events that carry a full subscription snapshot. */
export const SUBSCRIPTION_EVENTS = [
  "subscription.created",
  "subscription.activated",
  "subscription.trialing",
  "subscription.updated",
  "subscription.past_due",
  "subscription.paused",
  "subscription.resumed",
  "subscription.canceled",
  "subscription.imported",
] as const;

/** Recorded in the ledger only; the matching subscription.* event moves state. */
export const LEDGER_ONLY_EVENTS = ["transaction.completed", "transaction.payment_failed"] as const;

export class PaddleEventError extends Error {}

const STATUSES: readonly SubscriptionStatus[] = ["trialing", "active", "past_due", "canceled", "paused"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
/** Accept only parseable timestamps, normalised to ISO. */
const iso = (v: unknown): string | null => {
  const s = str(v);
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};

/** month/1 -> monthly, month/3 -> quarterly, year/1 -> yearly. Anything else is unknown. */
export function planFromBillingCycle(cycle: unknown): PaidPlan | null {
  const c = obj(cycle);
  if (!c) return null;
  const interval = c.interval;
  const frequency = Number(c.frequency);
  if (interval === "month" && frequency === 1) return "pro_monthly";
  if (interval === "month" && frequency === 3) return "pro_quarterly";
  if (interval === "year" && frequency === 1) return "pro_yearly";
  return null;
}

/**
 * Translate a verified Paddle notification into paddle_apply_event() args.
 * `bindingSecret` verifies custom_data's checkout binding; an unsigned or
 * forged user_id is dropped (p_user_id = null), never passed to SQL.
 * Throws PaddleEventError when the envelope is malformed or a subscription
 * snapshot cannot be mapped (unknown status or billing cycle) - the route
 * answers 4xx/5xx so the event shows as failed in Paddle and is retried.
 */
export function toApplyEventArgs(event: unknown, bindingSecret: string): ApplyEventArgs {
  const e = obj(event);
  const eventId = str(e?.event_id);
  const eventType = str(e?.event_type);
  const occurredAt = iso(e?.occurred_at);
  const data = obj(e?.data);
  if (!eventId || !eventType || !occurredAt || !data) {
    throw new PaddleEventError("malformed Paddle event envelope");
  }

  const base: ApplyEventArgs = {
    p_event_id: eventId,
    p_event_type: eventType,
    p_occurred_at: occurredAt,
    p_subscription_id: null,
    p_customer_id: null,
    p_user_id: null,
    p_price_id: null,
    p_plan: null,
    p_status: null,
    p_period_start: null,
    p_period_end: null,
    p_trial_end: null,
    p_cancel_at_period_end: false,
    p_canceled_at: null,
  };

  if (!(SUBSCRIPTION_EVENTS as readonly string[]).includes(eventType)) {
    // transaction.* and anything else: ledger only. subscription_id stays
    // null so the SQL records it without touching any subscription.
    return { ...base, p_customer_id: str(data.customer_id) };
  }

  const subscriptionId = str(data.id);
  if (!subscriptionId) throw new PaddleEventError(`${eventType}: missing subscription id`);

  const status = str(data.status) as SubscriptionStatus | null;
  if (!status || !STATUSES.includes(status)) {
    throw new PaddleEventError(`${eventType}: unknown status ${String(data.status)}`);
  }

  const items = Array.isArray(data.items) ? data.items.map(obj).filter((i): i is Json => !!i) : [];
  const firstPrice = obj(items[0]?.price);
  const plan = planFromBillingCycle(data.billing_cycle) ?? planFromBillingCycle(firstPrice?.billing_cycle);
  if (!plan) {
    throw new PaddleEventError(
      `${eventType}: unsupported billing cycle ${JSON.stringify(data.billing_cycle ?? firstPrice?.billing_cycle ?? null)}`,
    );
  }

  const period = obj(data.current_billing_period);
  const periodStart = iso(period?.starts_at);
  // A live subscription always has a period; fall back to the next bill date
  // so a trial/active row never lands without an end (which grants nothing).
  const periodEnd =
    iso(period?.ends_at) ??
    (status === "active" || status === "trialing" ? iso(data.next_billed_at) : null);

  const itemTrialEnd = items.map((i) => iso(obj(i.trial_dates)?.ends_at)).find(Boolean) ?? null;
  const trialEnd = itemTrialEnd ?? (status === "trialing" ? periodEnd : null);

  const scheduled = obj(data.scheduled_change);

  return {
    ...base,
    p_subscription_id: subscriptionId,
    p_customer_id: str(data.customer_id),
    p_user_id: verifiedUserIdFrom(data.custom_data, bindingSecret),
    p_price_id: str(firstPrice?.id),
    p_plan: plan,
    p_status: status,
    p_period_start: periodStart,
    p_period_end: periodEnd,
    p_trial_end: trialEnd,
    p_cancel_at_period_end: scheduled?.action === "cancel",
    p_canceled_at: iso(data.canceled_at),
  };
}

// ── Checkout configuration ──────────────────────────────────────────────────

export const PAID_PLANS: readonly PaidPlan[] = ["pro_monthly", "pro_quarterly", "pro_yearly"];

const PLAN_ENV: Record<PaidPlan, string> = {
  pro_monthly: "MONTHLY",
  pro_quarterly: "QUARTERLY",
  pro_yearly: "YEARLY",
};

/**
 * The Paddle price for a plan. PADDLE_PRICE_<PLAN> is the price with no trial;
 * PADDLE_PRICE_<PLAN>_TRIAL (optional) the same price with a trial period. The
 * trial price is used only when the server says the user is eligible, so the
 * browser can never pick a trial for itself.
 */
export function priceIdFor(
  plan: PaidPlan,
  trialEligible: boolean,
  env: Record<string, string | undefined> = process.env,
): { priceId: string; withTrial: boolean } | null {
  const key = PLAN_ENV[plan];
  const trialPrice = trialEligible ? env[`PADDLE_PRICE_${key}_TRIAL`] : undefined;
  if (trialPrice) return { priceId: trialPrice, withTrial: true };
  const paid = env[`PADDLE_PRICE_${key}`];
  return paid ? { priceId: paid, withTrial: false } : null;
}

/** Paddle Billing API base for PADDLE_ENVIRONMENT ("sandbox" or live). */
export function paddleApiBase(env: Record<string, string | undefined> = process.env): string {
  return env.PADDLE_ENVIRONMENT === "sandbox" ? "https://sandbox-api.paddle.com" : "https://api.paddle.com";
}
