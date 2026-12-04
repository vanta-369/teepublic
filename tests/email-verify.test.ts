// Email verification: where the confirmation link points, and how Supabase's
// link errors map to what /email-verified tells the user. Success is never
// derived from these - the page checks the real session - so the mapping only
// has to pick the right failure message.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

declare const __REPO_ROOT__: string; // defined by tests/run.mjs

const { emailConfirmRedirect, authBaseUrl, SITE_URL } = await import("../apps/dashboard/lib/authRedirect.ts");
const { verifyErrorFromCode, parseVerifyError } = await import("../apps/dashboard/lib/verifyEmail.ts");

test("production links always go to the canonical domain, never a Vercel URL", () => {
  assert.equal(SITE_URL, "https://www.higgstee.com");
  for (const origin of ["https://www.higgstee.com", "https://higgstee.com", "https://teepublic-abc123.vercel.app"]) {
    assert.equal(emailConfirmRedirect(origin), "https://www.higgstee.com/auth/confirm");
  }
});

test("local dev keeps its own origin", () => {
  assert.equal(emailConfirmRedirect("http://localhost:3030"), "http://localhost:3030/auth/confirm");
  assert.equal(authBaseUrl("http://127.0.0.1:3030/"), "http://127.0.0.1:3030");
});

test("Supabase error codes map to the right message", () => {
  assert.equal(verifyErrorFromCode("otp_expired"), "expired");
  assert.equal(verifyErrorFromCode("Email link is invalid or has expired"), "expired");
  assert.equal(verifyErrorFromCode("flow_state_expired"), "expired");
  assert.equal(verifyErrorFromCode("flow_state_not_found"), "expired");
  assert.equal(verifyErrorFromCode("pkce_code_verifier_not_found"), "other_browser");
  assert.equal(verifyErrorFromCode("bad_code_verifier"), "other_browser");
  assert.equal(verifyErrorFromCode("access_denied"), "invalid");
  assert.equal(verifyErrorFromCode("something new"), "invalid");
});

test("?error= values are narrowed; unknown ones read as invalid, never as success", () => {
  assert.equal(parseVerifyError(undefined), null);
  assert.equal(parseVerifyError(""), null);
  assert.equal(parseVerifyError("expired"), "expired");
  assert.equal(parseVerifyError("success"), "invalid");
});

test("no auth redirect in the dashboard points at a vercel.app host", () => {
  for (const f of [
    "apps/dashboard/app/api/auth/register/route.ts",
    "apps/dashboard/app/auth/confirm/route.ts",
    "apps/dashboard/lib/authRedirect.ts",
    "apps/dashboard/components/auth/VerifyResult.tsx",
  ]) {
    const src = readFileSync(path.join(__REPO_ROOT__, f), "utf8");
    assert.doesNotMatch(src.replace(/\/\/.*$/gm, ""), /vercel\.app/, f);
  }
});
