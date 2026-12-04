// Trial/plan UX: labels for never-subscribed accounts, plan preservation from
// /pricing through signup, and the admin setup check never leaking secrets.
// Source-level assertions read the real files, like no-server-storage.test.ts.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { asSelectablePlan, hasNeverSubscribed, planLabel, statusLabel } from "@/lib/accessLabel";

declare const __REPO_ROOT__: string;
const DASH = path.join(__REPO_ROOT__, "apps", "dashboard");
const src = (rel: string) => readFileSync(path.join(DASH, rel), "utf8");

test("a newly approved account with no trial or plan reads 'No subscription', not expired", () => {
  const a = { status: "expired", plan: "none", trial_end: null } as const;
  assert.equal(hasNeverSubscribed(a), true);
  assert.equal(statusLabel(a), "No subscription");
  assert.equal(planLabel(a), "No plan");
});

test("an ended trial and an ended subscription keep their own labels", () => {
  assert.equal(statusLabel({ status: "expired", plan: "trial", trial_end: "2026-01-01T00:00:00Z" }), "Trial ended");
  assert.equal(statusLabel({ status: "expired", plan: "pro_monthly", trial_end: null }), "Subscription ended");
  assert.equal(hasNeverSubscribed({ status: "expired", plan: "none", trial_end: "2026-01-01T00:00:00Z" }), false);
});

test("only the three paid plans can be carried through signup", () => {
  assert.equal(asSelectablePlan("pro_yearly"), "pro_yearly");
  for (const bad of ["trial", "none", "free", "pro_yearly ", "", null, 1, {}]) {
    assert.equal(asSelectablePlan(bad), null);
  }
});

test("pricing buttons go through /start, and only eligible visitors are offered a trial", () => {
  const pricing = src("app/pricing/page.tsx");
  for (const p of ["pro_monthly", "pro_quarterly", "pro_yearly"]) assert.match(pricing, new RegExp(`/start\\?plan=${p}`));
  assert.match(pricing, /get_my_trial_eligibility/);
  assert.match(pricing, /"Subscribe"/);
});

test("/start is public, and register only stores a whitelisted plan", () => {
  assert.match(src("lib/supabase/middleware.ts"), /"\/start"/);
  const register = src("app/api/auth/register/route.ts");
  assert.match(register, /asSelectablePlan\(/);
  assert.match(register, /selected_plan/);
});

test("no page still says the trial starts on admin approval", () => {
  const files = [
    "components/AuthForm.tsx",
    "app/pending/page.tsx",
    "app/verify-email/page.tsx",
    "components/auth/VerifyResult.tsx",
    "app/faq/page.tsx",
    "app/terms/page.tsx",
    "app/refund/page.tsx",
  ];
  for (const f of files) {
    assert.doesNotMatch(src(f), /trial (begins|starts) (after|when|once) (an )?(admin|your account is) approv/i, f);
  }
});

test("the admin setup check reports presence only, never a secret value", () => {
  const route = src("app/api/admin/billing/route.ts");
  const body = route.slice(route.indexOf("async function configCheck"), route.indexOf("export async function GET"));
  // Every variable is reduced to a boolean (or the non-secret environment name).
  for (const k of ["PADDLE_API_KEY", "PADDLE_WEBHOOK_SECRET", "PADDLE_CHECKOUT_BINDING_SECRET", "PADDLE_CLIENT_TOKEN", "SUPABASE_SERVICE_ROLE_KEY"]) {
    assert.match(body, new RegExp(`${k}: !!`), k);
  }
  assert.doesNotMatch(body, /return \{[^}]*\b(apiKey|token)\b\s*[,}]/);
  // Admin-gated like the rest of the route.
  assert.match(route, /check"\) === "config"[\s\S]*?configCheck/);
  assert.ok(route.indexOf("adminClient()") < route.indexOf('get("check")'));
});

// ── Inline checkout (/subscribe and /checkout) ──────────────────────────────

import { FRAME_TARGET, inlineCheckoutSettings } from "@/lib/billing/paddleJs";

test("checkout is embedded inline with Paddle's documented settings", () => {
  const s = inlineCheckoutSettings();
  assert.equal(s.displayMode, "inline");
  assert.equal(s.frameTarget, FRAME_TARGET);
  assert.ok(s.frameInitialHeight >= 450);
  assert.match(s.frameStyle, /min-width:\s*312px/);
  // Without this the browser paints a white backdrop behind the frame on our dark page.
  assert.match(s.frameStyle, /color-scheme:\s*light/);
  for (const f of ["components/billing/PlanCheckout.tsx", "components/site/PaymentLinkCheckout.tsx"]) {
    assert.match(src(f), /inlineCheckoutSettings\(\)/, f);
    assert.match(src(f), /settings/, f);
  }
  // The frame target element is always rendered by the shared layout.
  assert.match(src("components/billing/CheckoutLayout.tsx"), /className=\{`\$\{FRAME_TARGET\}/);
});

test("our pages never collect card details - Paddle's iframe does", () => {
  for (const f of [
    "components/billing/CheckoutLayout.tsx",
    "components/billing/PlanCheckout.tsx",
    "components/site/PaymentLinkCheckout.tsx",
    "app/subscribe/page.tsx",
  ]) {
    const s = src(f);
    assert.doesNotMatch(s, /<input|<form|card_?number|cvc|cvv/i, f);
    assert.doesNotMatch(s, /PADDLE_API_KEY|PADDLE_WEBHOOK_SECRET|PADDLE_CHECKOUT_BINDING_SECRET|SUPABASE_SERVICE_ROLE_KEY/, f);
  }
});

test("/subscribe creates the transaction on the server and grants nothing client-side", () => {
  const c = src("components/billing/PlanCheckout.tsx");
  assert.match(c, /fetch\("\/api\/billing\/checkout"/);
  assert.match(c, /transactionId: d\.transactionId/);
  // On completion it only polls the server's access state.
  assert.match(c, /"checkout\.completed"[\s\S]*?waitForAccess/);
  assert.match(c, /rpc\("get_my_access"\)/);
  assert.doesNotMatch(c, /\.rpc\("(admin_|paddle_)/);
});

test("/subscribe is gated by middleware (not public); expired accounts may reach it", () => {
  const mw = src("lib/supabase/middleware.ts");
  const list = mw.slice(mw.indexOf("const PUBLIC_PREFIXES"), mw.indexOf("];", mw.indexOf("const PUBLIC_PREFIXES")));
  assert.doesNotMatch(list, /"\/subscribe"/);
  assert.match(mw, /const PAYMENT = "\/subscribe"/);
  assert.match(mw, /access\?\.status === "expired" && \(pathname === SUBSCRIBE \|\| pathname === PAYMENT\)/);
  assert.match(src("app/start/route.ts"), /plan \? "\/subscribe"/);
});

// ── Admin table: Paddle trial countdown + next billing ──────────────────────

test("the admin trial/billing summary is admin-only, read-only and uses Paddle's timestamps", () => {
  const route = src("app/api/admin/billing/route.ts");
  const body = route.slice(route.indexOf("async function paddleSummary"), route.indexOf("export async function GET"));
  assert.match(body, /listSubscriptionsByIds\(/);
  assert.match(body, /trial_dates\?\.ends_at/);
  assert.match(body, /next_billed_at: s\.next_billed_at/);
  // Reads only: no writes to the database, no Paddle mutations.
  assert.doesNotMatch(body, /\.(insert|update|upsert|delete)\(|\.rpc\(|cancelSubscription|pauseSubscription|resumeSubscription|setTrialEnd|removeScheduledChange/);
  const get = route.slice(route.indexOf("export async function GET"));
  assert.ok(get.indexOf("adminClient()") < get.indexOf('get("summary")'), "admin gate runs first");
  assert.match(src("lib/billing/paddleApi.ts"), /assertPaddleId\(id, "sub"\)\)/);
});

test("the admin table shows days left next to trialing and refreshes after billing changes", () => {
  const ui = src("components/AdminUsers.tsx");
  assert.match(ui, /summary=paddle/);
  assert.match(ui, /suffix=\{left\}/);
  assert.match(ui, /setInterval\(\(\) => setNow\(Date\.now\(\)\)/);
  // AdminBilling's onChanged is load(), and load() refetches the Paddle dates.
  assert.match(ui, /onChanged=\{load\}/);
  assert.match(ui, /const load = useCallback\(async \(\) => \{\s*setError\(null\);\s*void loadPaddle\(\);/);
  assert.match(ui, /Next billing/);
});

// ── Manage days ─────────────────────────────────────────────────────────────

import { newEndDate, remainingDays } from "@/lib/adminDays";

test("manage-days date maths", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const end = new Date("2026-12-11T12:00:00Z");
  const day = 86_400_000;
  assert.equal(newEndDate("add", end, 3, null, now)?.getTime(), end.getTime() + 3 * day);
  // Adding to an ended grant counts from now, not from the old end.
  assert.equal(newEndDate("add", new Date("2026-11-01T00:00:00Z"), 2, null, now)?.getTime(), now.getTime() + 2 * day);
  assert.equal(newEndDate("subtract", end, 2, null, now)?.getTime(), end.getTime() - 2 * day);
  assert.equal(newEndDate("subtract", null, 2, null, now), null);
  assert.equal(newEndDate("set_remaining", end, 5, null, now)?.getTime(), now.getTime() + 5 * day);
  assert.equal(newEndDate("end_now", end, null, null, now)?.getTime(), now.getTime());
  for (const bad of [0, -1, NaN, 4000]) assert.equal(newEndDate("add", end, bad, null, now), null);
  assert.equal(newEndDate("set_date", end, null, "not-a-date", now), null);
  assert.equal(remainingDays(end, now), 7);
  assert.equal(remainingDays(now, now), 0);
});

test("manage days keeps access and billing apart, and confirms billing changes", () => {
  const m = src("components/admin/ManageDaysModal.tsx");
  assert.match(m, /rpc\("admin_adjust_manual_access"/);
  // Paddle trials move only through the server route (Paddle's API) ...
  assert.match(m, /action: cancelsPaddle \? "cancel_now" : "set_trial_end"/);
  // ... behind an explicit acknowledgement, with the new charge date shown.
  assert.match(m, /canSubmit = !problem && !busy && \(!billing \|\| ack\)/);
  assert.match(m, /first charge date in Paddle to/);
  // Paid subscriptions are never re-dated: no other Paddle action is reachable here.
  assert.doesNotMatch(m, /"(pause|resume|cancel_at_period_end|undo_scheduled_change)"/);
  // Custom modal, no native prompts.
  assert.doesNotMatch(m, /window\.(prompt|confirm|alert)/);
  // The server keeps the adjustment context in the audit entry.
  assert.match(src("app/api/admin/billing/route.ts"), /context: audit/);
});
