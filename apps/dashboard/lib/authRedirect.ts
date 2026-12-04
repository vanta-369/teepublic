// Where Supabase sends people back after they click an auth email link.
//
// Production always uses the canonical domain - never the origin the request
// happened to arrive on, which on Vercel can be a *.vercel.app deployment URL
// that isn't (and shouldn't be) in Supabase's redirect allow-list. Local dev
// keeps its own origin so the flow can be tested on localhost:3030.
//
// Pure (no Node or browser APIs), so the signup route and the browser's
// "resend" button build the exact same URL.

/** The live site. The apex higgstee.com 308s here. */
export const SITE_URL = "https://www.higgstee.com";

/** Route that receives the verification link (app/auth/confirm/route.ts). */
export const AUTH_CONFIRM_PATH = "/auth/confirm";

function isLocal(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

/** Base URL for auth redirects: the request's own origin on localhost, else SITE_URL. */
export function authBaseUrl(origin: string): string {
  return isLocal(origin) ? origin.replace(/\/$/, "") : SITE_URL;
}

/** `emailRedirectTo` for signUp / resend. */
export function emailConfirmRedirect(origin: string): string {
  return `${authBaseUrl(origin)}${AUTH_CONFIRM_PATH}`;
}
