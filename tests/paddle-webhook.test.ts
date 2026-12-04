// Paddle Billing webhook: signature verification, event translation, and the
// SQL write path's guarantees (asserted against the migration text - these do
// not connect to Postgres).

import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  PaddleEventError,
  planFromBillingCycle,
  priceIdFor,
  signCheckoutBinding,
  toApplyEventArgs as translate,
  verifiedUserIdFrom,
  verifyPaddleSignature,
} from "@/lib/billing/paddle";

const BINDING_SECRET = "test-binding-secret";
const toApplyEventArgs = (event: unknown) => translate(event, BINDING_SECRET);

declare const __REPO_ROOT__: string;
const ROOT = __REPO_ROOT__;

const SECRET = "pdl_ntfset_test_secret";
const NOW = 1_764_000_000;

function sign(body: string, ts = NOW, secret = SECRET): string {
  const h1 = createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex");
  return `ts=${ts};h1=${h1}`;
}

// ── Signature ───────────────────────────────────────────────────────────────

test("a correctly signed body verifies", () => {
  const body = '{"event_id":"evt_1"}';
  assert.equal(verifyPaddleSignature(body, sign(body), SECRET, NOW), true);
});

test("a tampered body, wrong secret, missing or garbled header all fail", () => {
  const body = '{"event_id":"evt_1"}';
  assert.equal(verifyPaddleSignature(body + " ", sign(body), SECRET, NOW), false);
  assert.equal(verifyPaddleSignature(body, sign(body, NOW, "other"), SECRET, NOW), false);
  assert.equal(verifyPaddleSignature(body, null, SECRET, NOW), false);
  assert.equal(verifyPaddleSignature(body, "garbage", SECRET, NOW), false);
  assert.equal(verifyPaddleSignature(body, `ts=${NOW};h1=zz`, SECRET, NOW), false);
  assert.equal(verifyPaddleSignature(body, sign(body), "", NOW), false);
});

test("an old or future timestamp is rejected (replay window)", () => {
  const body = "{}";
  assert.equal(verifyPaddleSignature(body, sign(body, NOW - 301), SECRET, NOW), false);
  assert.equal(verifyPaddleSignature(body, sign(body, NOW + 301), SECRET, NOW), false);
  assert.equal(verifyPaddleSignature(body, sign(body, NOW - 299), SECRET, NOW), true);
});

test("any of several h1 values passes (secret rotation)", () => {
  const body = "{}";
  const good = sign(body).split(";h1=")[1];
  const header = `ts=${NOW};h1=${"0".repeat(64)};h1=${good}`;
  assert.equal(verifyPaddleSignature(body, header, SECRET, NOW), true);
});

// ── Translation ─────────────────────────────────────────────────────────────

const USER = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";

function subEvent(type: string, data: Record<string, unknown>) {
  return {
    event_id: "evt_01abc",
    event_type: type,
    occurred_at: "2026-12-04T10:00:00.000000Z",
    notification_id: "ntf_01",
    data: {
      id: "sub_01",
      status: "active",
      customer_id: "ctm_01",
      custom_data: { user_id: USER, binding: signCheckoutBinding(USER, BINDING_SECRET) },
      billing_cycle: { interval: "month", frequency: 1 },
      current_billing_period: {
        starts_at: "2026-12-04T10:00:00Z",
        ends_at: "2027-01-04T10:00:00Z",
      },
      next_billed_at: "2027-01-04T10:00:00Z",
      scheduled_change: null,
      canceled_at: null,
      items: [{ price: { id: "pri_monthly", billing_cycle: { interval: "month", frequency: 1 } } }],
      ...data,
    },
  };
}

test("billing cycles map to the three plans, nothing else", () => {
  assert.equal(planFromBillingCycle({ interval: "month", frequency: 1 }), "pro_monthly");
  assert.equal(planFromBillingCycle({ interval: "month", frequency: 3 }), "pro_quarterly");
  assert.equal(planFromBillingCycle({ interval: "year", frequency: 1 }), "pro_yearly");
  assert.equal(planFromBillingCycle({ interval: "week", frequency: 1 }), null);
  assert.equal(planFromBillingCycle(null), null);
});

test("subscription.created maps to a full snapshot bound to the checkout user", () => {
  const a = toApplyEventArgs(subEvent("subscription.created", {}));
  assert.equal(a.p_event_id, "evt_01abc");
  assert.equal(a.p_subscription_id, "sub_01");
  assert.equal(a.p_customer_id, "ctm_01");
  assert.equal(a.p_user_id, USER);
  assert.equal(a.p_plan, "pro_monthly");
  assert.equal(a.p_status, "active");
  assert.equal(a.p_price_id, "pri_monthly");
  assert.equal(a.p_period_end, "2027-01-04T10:00:00.000Z");
  assert.equal(a.p_occurred_at, "2026-12-04T10:00:00.000Z");
  assert.equal(a.p_cancel_at_period_end, false);
});

test("a trial carries its end date", () => {
  const a = toApplyEventArgs(
    subEvent("subscription.trialing", {
      status: "trialing",
      billing_cycle: { interval: "month", frequency: 3 },
      items: [{ price: { id: "pri_q" }, trial_dates: { starts_at: "2026-12-04T10:00:00Z", ends_at: "2026-12-11T10:00:00Z" } }],
    }),
  );
  assert.equal(a.p_status, "trialing");
  assert.equal(a.p_plan, "pro_quarterly");
  assert.equal(a.p_trial_end, "2026-12-11T10:00:00.000Z");
});

test("a scheduled cancellation keeps access to period end; a cancellation ends it", () => {
  const scheduled = toApplyEventArgs(
    subEvent("subscription.updated", { scheduled_change: { action: "cancel", effective_at: "2027-01-04T10:00:00Z" } }),
  );
  assert.equal(scheduled.p_status, "active");
  assert.equal(scheduled.p_cancel_at_period_end, true);

  const canceled = toApplyEventArgs(
    subEvent("subscription.canceled", {
      status: "canceled",
      current_billing_period: null,
      canceled_at: "2027-01-04T10:00:00Z",
    }),
  );
  assert.equal(canceled.p_status, "canceled");
  assert.equal(canceled.p_period_end, null);
  assert.equal(canceled.p_canceled_at, "2027-01-04T10:00:00.000Z");
});

test("paused and past_due map through unchanged", () => {
  assert.equal(toApplyEventArgs(subEvent("subscription.paused", { status: "paused", current_billing_period: null })).p_status, "paused");
  assert.equal(toApplyEventArgs(subEvent("subscription.past_due", { status: "past_due" })).p_status, "past_due");
});

test("a malformed custom_data.user_id is dropped, never passed to SQL", () => {
  for (const bad of ["not-a-uuid", "'; drop table profiles; --", 42, null]) {
    assert.equal(toApplyEventArgs(subEvent("subscription.created", { custom_data: { user_id: bad } })).p_user_id, null);
  }
});

// ── Checkout binding (custom_data is browser-controlled) ────────────────────

const OTHER = "11111111-2222-4333-8444-555555555555";

test("an unsigned client-provided user_id is ignored", () => {
  const a = toApplyEventArgs(subEvent("subscription.created", { custom_data: { user_id: OTHER } }));
  assert.equal(a.p_user_id, null);
});

test("a binding for one user cannot be reused for another", () => {
  const forged = { user_id: OTHER, binding: signCheckoutBinding(USER, BINDING_SECRET) };
  assert.equal(toApplyEventArgs(subEvent("subscription.created", { custom_data: forged })).p_user_id, null);
});

test("a binding made with another secret, or garbled, is ignored", () => {
  assert.equal(verifiedUserIdFrom({ user_id: USER, binding: signCheckoutBinding(USER, "wrong") }, BINDING_SECRET), null);
  assert.equal(verifiedUserIdFrom({ user_id: USER, binding: "v1.zz" }, BINDING_SECRET), null);
  assert.equal(verifiedUserIdFrom({ user_id: USER, binding: "v2." + "a".repeat(64) }, BINDING_SECRET), null);
  assert.equal(verifiedUserIdFrom({ user_id: USER, binding: signCheckoutBinding(USER, BINDING_SECRET) }, ""), null);
});

test("a server-signed binding verifies (case-insensitively on the id)", () => {
  const binding = signCheckoutBinding(USER, BINDING_SECRET);
  assert.equal(verifiedUserIdFrom({ user_id: USER.toUpperCase(), binding }, BINDING_SECRET), USER);
});

// ── Trial price selection ───────────────────────────────────────────────────

test("the trial price is used only when the server says the user is eligible", () => {
  const env = { PADDLE_PRICE_MONTHLY: "pri_paid", PADDLE_PRICE_MONTHLY_TRIAL: "pri_trial" };
  assert.deepEqual(priceIdFor("pro_monthly", true, env), { priceId: "pri_trial", withTrial: true });
  assert.deepEqual(priceIdFor("pro_monthly", false, env), { priceId: "pri_paid", withTrial: false });
  assert.deepEqual(priceIdFor("pro_monthly", true, { PADDLE_PRICE_MONTHLY: "pri_paid" }), { priceId: "pri_paid", withTrial: false });
  assert.equal(priceIdFor("pro_yearly", false, env), null);
});

test("the checkout route takes the user from the session, never the body", () => {
  const src = readFileSync(path.join(ROOT, "apps/dashboard/app/api/billing/checkout/route.ts"), "utf8");
  assert.match(src, /requireAccess\(supabase/);
  assert.match(src, /user_id: access\.user_id/);
  assert.match(src, /binding: signCheckoutBinding\(access\.user_id/);
  assert.ok(!/body\??\.(user_id|userId|trial|price)/.test(src), "the body may carry only the plan");
  assert.match(src, /get_my_trial_eligibility/);
  assert.match(src, /\.eq\("user_id", access\.user_id\)/, "customer lookup must be the caller's own");
});

test("transaction events are ledger-only: no subscription, no status", () => {
  const a = toApplyEventArgs({
    event_id: "evt_tx",
    event_type: "transaction.payment_failed",
    occurred_at: "2026-12-04T10:00:00Z",
    data: { id: "txn_01", subscription_id: "sub_01", customer_id: "ctm_01" },
  });
  assert.equal(a.p_subscription_id, null);
  assert.equal(a.p_status, null);
  assert.equal(a.p_plan, null);
});

test("malformed envelopes and unmappable snapshots throw", () => {
  assert.throws(() => toApplyEventArgs({}), PaddleEventError);
  assert.throws(() => toApplyEventArgs({ event_id: "e", event_type: "subscription.created", occurred_at: "nope", data: {} }), PaddleEventError);
  assert.throws(() => toApplyEventArgs(subEvent("subscription.created", { status: "weird" })), PaddleEventError);
  assert.throws(
    () => toApplyEventArgs(subEvent("subscription.created", { billing_cycle: { interval: "week", frequency: 1 }, items: [] })),
    PaddleEventError,
  );
});

test("nothing that leaves the translator is listing content", () => {
  // The args go to Supabase; keep them to ids, statuses and timestamps.
  const a = toApplyEventArgs(subEvent("subscription.created", {}));
  for (const key of Object.keys(a)) assert.match(key, /^p_/);
});

// ── The SQL write path (0015) ───────────────────────────────────────────────

const SQL = readFileSync(path.join(ROOT, "apps/dashboard/supabase/migrations/0015_paddle_billing.sql"), "utf8");
const EXEC = SQL.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

test("paddle_apply_event is callable by the service role only", () => {
  assert.match(EXEC, /revoke all on function public\.paddle_apply_event\([\s\S]*?\)\s+from public, anon, authenticated;/);
  assert.match(EXEC, /grant execute on function public\.paddle_apply_event\([\s\S]*?\)\s+to service_role;/);
  assert.ok(!/grant execute on function public\.paddle_apply_event[\s\S]*?to authenticated/.test(EXEC));
});

test("events are deduped by event_id before anything is applied", () => {
  const dedupe = EXEC.indexOf("on conflict (provider, event_id) do nothing");
  assert.ok(dedupe > 0);
  assert.ok(dedupe < EXEC.indexOf("insert into public.subscriptions"));
});

test("an older event can never overwrite a newer subscription state", () => {
  assert.match(EXEC, /where s\.last_event_at is null or s\.last_event_at <= excluded\.last_event_at/);
});

test("a subscription's user binding never moves once set", () => {
  const update = EXEC.slice(EXEC.indexOf("on conflict (provider, provider_subscription_id) do update set"));
  const setList = update.slice(0, update.indexOf("where s.last_event_at"));
  assert.ok(!/user_id\s*=/.test(setList), "user_id must not be in the conflict update");
});

test("the ledger stores ids and a status, never Paddle's raw payload", () => {
  const ledger = EXEC.slice(EXEC.indexOf("insert into public.billing_events"), EXEC.indexOf("on conflict (provider, event_id)"));
  assert.match(ledger, /jsonb_build_object\(/);
  assert.ok(!/email|address|items|custom_data/i.test(ledger));
});

test("the profile sync never overrides a suspension, a rejection or the approval gate", () => {
  assert.match(EXEC, /when p\.account_status in \('suspended','cancelled'\) then p\.account_status/);
  assert.match(EXEC, /when p\.approved is not true\s+then p\.account_status/);
});

test("compute_access: a provider subscription without a period end grants nothing", () => {
  assert.match(EXEC, /s\.provider <> 'manual'\s+and s\.current_period_end is not null/);
});

// ── 0016: verified binding, one trial per person, reconciliation ────────────

const SQL16 = readFileSync(
  path.join(ROOT, "apps/dashboard/supabase/migrations/0016_billing_binding_trials_reconcile.sql"),
  "utf8",
);
const EXEC16 = SQL16.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

function fnBody(name: string): string {
  const start = EXEC16.indexOf(`create or replace function public.${name}(`);
  assert.ok(start >= 0, `${name} not defined in 0016`);
  return EXEC16.slice(start, EXEC16.indexOf("end; $$;", start));
}

test("0016 deletes nothing and drops nothing", () => {
  assert.ok(!/\b(delete from|drop table|truncate)\b/i.test(EXEC16));
});

test("trial claims survive account deletion and are not readable by users", () => {
  assert.match(EXEC16, /user_id\s+uuid\s+references auth\.users \(id\) on delete set null/);
  assert.match(EXEC16, /alter table public\.trial_claims enable row level security;/);
  assert.ok(!/create policy[^;]*trial_claims/i.test(EXEC16), "trial_claims must have no policies");
});

test("the app trial on approval is granted only if this person never had one", () => {
  const body = fnBody("admin_approve_user");
  assert.match(body, /is_admin\(\)/);
  assert.match(body, /not exists \(select 1 from public\.trial_claims c where c\.email_hash = v_hash\)/);
  assert.match(body, /insert into public\.trial_claims/);
});

test("a repeated Paddle trial is flagged and grants no access", () => {
  const snap = fnBody("paddle_apply_snapshot");
  assert.match(snap, /v_blocked := v_claim_sub is distinct from p_subscription_id/);
  assert.match(snap, /provider_customer_id = p_customer_id[\s\S]*?trial_end is not null/);
  const access = fnBody("compute_access");
  assert.match(access, /and not \(s\.status = 'trialing' and s\.trial_blocked\)/);
});

test("only a processed event is a duplicate; an unmatched one is retried", () => {
  const body = fnBody("paddle_apply_event");
  assert.match(body, /if v_processed is not null then\s+return 'duplicate';/);
});

test("the internal apply function is service-role only; admin RPCs check is_admin", () => {
  assert.match(EXEC16, /revoke all on function public\.paddle_apply_snapshot\([\s\S]*?\)\s+from public, anon, authenticated;/);
  assert.match(EXEC16, /grant execute on function public\.paddle_apply_snapshot\([\s\S]*?\)\s+to service_role;/);
  assert.match(EXEC16, /revoke all on function public\.paddle_apply_event\([\s\S]*?\)\s+from public, anon, authenticated;/);
  for (const fn of ["admin_list_unmatched_billing_events", "admin_reconcile_paddle_event"]) {
    assert.match(fnBody(fn), /if not public\.is_admin\(\) then raise exception 'not authorized'/);
  }
});

test("reconciliation never moves an existing binding", () => {
  assert.match(fnBody("paddle_apply_snapshot"), /is bound to another user/);
});

test("the ledger snapshot holds no customer details", () => {
  const body = fnBody("paddle_apply_event");
  const snapshot = body.slice(body.indexOf("v_snapshot := jsonb_build_object("), body.indexOf("insert into public.billing_events"));
  assert.ok(!/email|address|name|custom_data|items/i.test(snapshot.replace(/subscription_id|customer_id|price_id/g, "")));
});

// ── 0017: Paddle owns the trial; manual access is kept apart from billing ───

const SQL17 = readFileSync(
  path.join(ROOT, "apps/dashboard/supabase/migrations/0017_admin_billing_controls.sql"),
  "utf8",
);
const EXEC17 = SQL17.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

function fnBody17(name: string): string {
  const start = EXEC17.indexOf(`create or replace function public.${name}(`);
  assert.ok(start >= 0, `${name} not defined in 0017`);
  return EXEC17.slice(start, EXEC17.indexOf("end; $$;", start));
}

test("0017 deletes and drops nothing", () => {
  assert.ok(!/\b(delete from|drop table|drop function|truncate)\b/i.test(EXEC17));
});

test("approval no longer starts a trial", () => {
  const body = fnBody17("admin_approve_user");
  assert.ok(!/trial_start\s*=|trial_end\s*=|trial_claims/.test(body), "approval must not grant or claim a trial");
});

test("admin manual-access functions only ever write provider = 'manual' rows", () => {
  for (const fn of ["admin_grant_manual_access", "admin_set_manual_access_end", "admin_revoke_access"]) {
    const body = fnBody17(fn);
    assert.match(body, /if not public\.is_admin\(\) then raise exception 'not authorized'/);
    const writes = [...body.matchAll(/(insert into|update) public\.subscriptions[\s\S]*?;/g)].map((m) => m[0]);
    assert.ok(writes.length > 0, `${fn} writes nothing?`);
    for (const w of writes) assert.match(w, /'manual'/, `${fn} writes a non-manual row: ${w}`);
  }
});

test("revoking access no longer marks Paddle subscriptions canceled locally", () => {
  assert.match(fnBody17("admin_revoke_access"), /provider = 'manual'/);
});

test("compute_access grants from any current subscription row, not from profiles.plan", () => {
  const body = fnBody17("compute_access");
  assert.match(body, /when paid_ok and sub_status = 'trialing'\s+then 'trialing'/);
  assert.match(body, /when paid_ok\s+then 'active'/);
  assert.match(body, /and not \(s\.status = 'trialing' and s\.trial_blocked\)/);
});

test("the admin billing route is admin-only and acts only on the user's own Paddle row", () => {
  const src = readFileSync(path.join(ROOT, "apps/dashboard/app/api/admin/billing/route.ts"), "utf8");
  assert.match(src, /if \(!gate\.access\.is_admin\)/);
  assert.match(src, /\.eq\("user_id", user\)\s*\.eq\("provider", "paddle"\)\s*\.eq\("provider_subscription_id", subscription\)/);
  assert.ok(!/\.(insert|update|upsert|delete)\(/.test(src), "billing state is written only by the webhook");
});

test("the webhook cancels a repeat trial at Paddle before it can charge", () => {
  const src = readFileSync(path.join(ROOT, "apps/dashboard/app/api/webhooks/paddle/route.ts"), "utf8");
  assert.match(src, /trial_blocked[\s\S]*cancelSubscription\(args\.p_subscription_id, "immediately"\)/);
});

test("checkout refuses a second live Paddle subscription", () => {
  const src = readFileSync(path.join(ROOT, "apps/dashboard/app/api/billing/checkout/route.ts"), "utf8");
  assert.match(src, /LIVE_PADDLE_STATUSES = \["trialing", "active", "past_due", "paused"\]/);
  assert.match(src, /already_subscribed/);
});

// ── /checkout: Paddle default payment link ──────────────────────────────────

import { TRANSACTION_ID_RE } from "@/lib/billing/paddleJs";

const CHECKOUT_PAGE = readFileSync(path.join(ROOT, "apps/dashboard/app/checkout/page.tsx"), "utf8");
const CHECKOUT_CLIENT = readFileSync(path.join(ROOT, "apps/dashboard/components/site/PaymentLinkCheckout.tsx"), "utf8");
const PADDLE_JS_SRC = readFileSync(path.join(ROOT, "apps/dashboard/lib/billing/paddleJs.ts"), "utf8");
const MIDDLEWARE = readFileSync(path.join(ROOT, "apps/dashboard/lib/supabase/middleware.ts"), "utf8");

test("/checkout is public (works signed out)", () => {
  const list = MIDDLEWARE.slice(MIDDLEWARE.indexOf("const PUBLIC_PREFIXES"), MIDDLEWARE.indexOf("];", MIDDLEWARE.indexOf("const PUBLIC_PREFIXES")));
  assert.match(list, /"\/checkout"/);
});

test("/checkout without _ptxn redirects to /pricing", () => {
  assert.match(CHECKOUT_PAGE, /params\._ptxn/);
  assert.match(CHECKOUT_PAGE, /if \(!ptxn\) redirect\("\/pricing"\)/);
});

test("only well-formed transaction ids reach Paddle.js", () => {
  assert.ok(TRANSACTION_ID_RE.test("txn_01h04vsc0qhwtsbsxh3422wjs4"));
  for (const bad of ["", "txn_", "sub_01h04vsc0qhwtsbsxh3422wjs4", "txn_01H<script>", "txn_01h04vsc0q hw", "javascript:alert(1)"]) {
    assert.equal(TRANSACTION_ID_RE.test(bad), false, bad);
  }
  assert.match(CHECKOUT_PAGE, /!TRANSACTION_ID_RE\.test\(ptxn\)/);
});

test("Paddle.js is initialised with the client token and the configured environment", () => {
  assert.match(CHECKOUT_PAGE, /process\.env\.PADDLE_CLIENT_TOKEN/);
  assert.match(CHECKOUT_PAGE, /process\.env\.PADDLE_ENVIRONMENT === "sandbox"/);
  assert.match(PADDLE_JS_SRC, /P\.Environment\.set\("sandbox"\)/);
  assert.match(PADDLE_JS_SRC, /P\.Initialize\(\{\s*token,/);
});

test("no server secret is read by the checkout page or shipped to the browser", () => {
  const SECRETS = /PADDLE_API_KEY|PADDLE_WEBHOOK_SECRET|PADDLE_CHECKOUT_BINDING_SECRET|SUPABASE_SERVICE_ROLE_KEY/;
  for (const [name, src] of [["page", CHECKOUT_PAGE], ["client", CHECKOUT_CLIENT], ["paddleJs", PADDLE_JS_SRC]] as const) {
    assert.ok(!SECRETS.test(src), `${name} references a server secret`);
  }
  assert.match(CHECKOUT_CLIENT, /^"use client";/);
  assert.ok(!/process\.env/.test(CHECKOUT_CLIENT), "the client component must get config only via props");
});

test("client-side checkout success grants nothing", () => {
  for (const src of [CHECKOUT_CLIENT, PADDLE_JS_SRC]) {
    assert.ok(!/supabase|\.rpc\(|fetch\(\s*["'`]\/api/.test(src), "the payment-link page must not touch access or the API");
  }
});

test("invalid transactions, Paddle errors, closing and slow loads all have a state", () => {
  for (const ev of ["checkout.loaded", "checkout.completed", "checkout.closed", "checkout.error"]) {
    assert.ok(CHECKOUT_CLIENT.includes(`"${ev}"`), ev);
  }
  assert.match(CHECKOUT_CLIENT, /GIVE_UP_MS/);
  assert.match(CHECKOUT_PAGE, /This payment link isn't valid/);
  assert.match(CHECKOUT_PAGE, /Checkout is unavailable right now/);
});
