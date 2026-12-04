// Email-verification outcomes shared by /auth/confirm (server) and
// /email-verified (server page + client view). Pure - no Supabase calls.

/** Why a verification link didn't produce a verified, signed-in user. */
export type VerifyError =
  /** Expired or already used - Supabase reports both as otp_expired. */
  | "expired"
  /** Malformed, tampered with, or not a verification link. */
  | "invalid"
  /** PKCE link opened in a different browser than the one used to sign up. */
  | "other_browser";

const VERIFY_ERRORS: readonly VerifyError[] = ["expired", "invalid", "other_browser"];

/** Narrow a ?error= query value; anything unknown is treated as "invalid". */
export function parseVerifyError(value: string | null | undefined): VerifyError | null {
  if (!value) return null;
  return (VERIFY_ERRORS as readonly string[]).includes(value) ? (value as VerifyError) : "invalid";
}

/**
 * Map a Supabase error code / message (from the redirect's error_code, or an
 * AuthError from verifyOtp / exchangeCodeForSession) to what we tell the user.
 */
export function verifyErrorFromCode(codeOrMessage: string): VerifyError {
  const s = codeOrMessage.toLowerCase();
  if (s.includes("verifier")) return "other_browser"; // pkce_code_verifier_not_found, bad_code_verifier
  if (s.includes("expired") || s.includes("otp_expired")) return "expired"; // otp_expired, flow_state_expired
  if (s.includes("flow_state_not_found")) return "expired"; // code already exchanged
  return "invalid";
}
