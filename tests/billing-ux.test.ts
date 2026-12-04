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
