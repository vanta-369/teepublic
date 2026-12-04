import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import { getMyAccess } from "@/lib/access.server";
import { parseVerifyError } from "@/lib/verifyEmail";
import { Logo } from "@/components/site/Logo";
import { VerifyResult, type VerifyState } from "@/components/auth/VerifyResult";

export const metadata: Metadata = { title: "Email verification" };
export const dynamic = "force-dynamic";

// Landing page after /auth/confirm. What it shows comes from the REAL session,
// read server-side with auth.getUser() (revalidated with Supabase) - never from
// the URL. "Email verified successfully!" needs a signed-in user whose email is
// confirmed, so typing /email-verified into the address bar can't fake it.
export default async function EmailVerifiedPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const error = parseVerifyError((await searchParams).error);

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const verified = Boolean(user?.email_confirmed_at);

  let state: VerifyState;
  if (verified) {
    // A failed link while already verified = the link was used before.
    state = error ? { kind: "already" } : { kind: "success" };
  } else if (error) {
    state = { kind: "error", error };
  } else {
    // No error from Supabase, but no verified session either.
    state = { kind: "signin" };
  }

  // Verified accounts still wait for an admin before the trial starts.
  let awaitingApproval = false;
  if (verified) {
    const access = await getMyAccess();
    awaitingApproval = access?.status === "pending_approval";
  }

  return (
    <main className="min-h-screen flex flex-col items-center justify-center px-4 py-10 sm:py-16">
      <div className="mb-8">
        <Logo />
      </div>
      <VerifyResult state={state} email={user?.email ?? ""} awaitingApproval={awaitingApproval} />
    </main>
  );
}
