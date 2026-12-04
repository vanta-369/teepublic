// GET /auth/confirm - the target of the signup confirmation email.
//
// Handles every shape the link can arrive in, then hands off to
// /email-verified, which decides what to show from the REAL session (it never
// trusts a query flag for success):
//
//   ?token_hash=…&type=signup|email   custom email template (recommended):
//                                     verifyOtp() server-side. Works on any
//                                     device and always yields a session.
//   ?code=…                           Supabase's default template (PKCE):
//                                     Supabase has already checked the token;
//                                     exchange the code for a session. Needs
//                                     the code-verifier cookie set at signup,
//                                     i.e. the same browser.
//   ?error=…&error_code=…             Supabase rejected the link (expired,
//                                     already used, invalid).
//
// Cookies written by the server client here are carried on the redirect.

import { NextResponse, type NextRequest } from "next/server";
import type { EmailOtpType } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { authBaseUrl } from "@/lib/authRedirect";
import { verifyErrorFromCode, type VerifyError } from "@/lib/verifyEmail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Only email-verification link types belong on this route.
const VERIFY_TYPES = new Set<EmailOtpType>(["signup", "email"]);

export async function GET(req: NextRequest) {
  const { searchParams, origin } = req.nextUrl;
  const base = authBaseUrl(origin);

  const done = (error?: VerifyError) => {
    const url = new URL("/email-verified", base);
    if (error) url.searchParams.set("error", error);
    return NextResponse.redirect(url);
  };

  // 1. Supabase already refused the link.
  const linkError = searchParams.get("error_code") ?? searchParams.get("error");
  if (linkError) return done(verifyErrorFromCode(linkError));

  const supabase = await createClient();

  // 2. token_hash link: verify it here.
  const tokenHash = searchParams.get("token_hash");
  const type = searchParams.get("type") as EmailOtpType | null;
  if (tokenHash && type) {
    if (!VERIFY_TYPES.has(type)) return done("invalid");
    const { error } = await supabase.auth.verifyOtp({ type, token_hash: tokenHash });
    return error ? done(verifyErrorFromCode(error.code ?? error.message)) : done();
  }

  // 3. PKCE code: Supabase verified the token; finish the sign-in.
  const code = searchParams.get("code");
  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    return error ? done(verifyErrorFromCode(error.code ?? error.message)) : done();
  }

  // 4. Nothing usable on the URL.
  return done("invalid");
}
