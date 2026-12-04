// /subscribe?plan=pro_monthly|pro_quarterly|pro_yearly - Higgstee's payment page.
//
// The Paddle checkout is embedded INLINE here (Paddle's iframe renders the
// email / country / card steps); there is no overlay. Card details are typed
// into Paddle's frame and never reach this app.
//
// Middleware gates this route like the app: signed out -> sign-in; pending
// verification / approval / suspended -> their state page. An 'expired'
// account (approved, no current access) is allowed here to subscribe.
// The checkout API re-checks all of that and creates the transaction; the
// signed webhook is still the only thing that grants access.

import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { SiteShell } from "@/components/site/SiteShell";
import { PlanCheckout } from "@/components/billing/PlanCheckout";
import { createClient } from "@/lib/supabase/server";
import { asSelectablePlan } from "@/lib/accessLabel";

export const metadata: Metadata = {
  title: "Complete your subscription",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

export default async function SubscribePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const plan = asSelectablePlan(Array.isArray(params.plan) ? params.plan[0] : params.plan);
  if (!plan) redirect("/dashboard/subscription");

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect(`/signin?next=${encodeURIComponent(`/subscribe?plan=${plan}`)}`);

  // Wording only - the checkout API picks the trial or non-trial price itself.
  const { data: eligible } = await supabase.rpc("get_my_trial_eligibility");
  const trialEligible = eligible === true;

  const clientToken = process.env.PADDLE_CLIENT_TOKEN ?? "";
  const environment = process.env.PADDLE_ENVIRONMENT === "sandbox" ? "sandbox" : "production";

  return (
    <SiteShell>
      <div className="mx-auto max-w-6xl px-5 pt-12 pb-16">
        <div className="mb-10 text-center">
          <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-zinc-900 dark:text-zinc-100">
            Complete your <span className="text-accent-600 dark:text-accent-400">subscription</span>
          </h1>
          <p className="mt-3 text-base sm:text-lg text-zinc-500 dark:text-zinc-400">
            {trialEligible
              ? "Start your 7-day free trial and get full access to all Higgstee tools."
              : "Get full access to all Higgstee tools."}
          </p>
        </div>

        {clientToken ? (
          <PlanCheckout
            plan={plan}
            email={user.email ?? null}
            trialEligible={trialEligible}
            clientToken={clientToken}
            environment={environment}
          />
        ) : (
          <div className="surface mx-auto max-w-lg p-7 text-center space-y-4">
            <span className="chip-err">Checkout problem</span>
            <p className="text-sm text-zinc-400">Online payment is temporarily unavailable. Please try again later or contact us.</p>
            <div className="flex flex-wrap justify-center gap-2">
              <Link href="/dashboard/subscription" className="btn-primary">Back to subscription</Link>
              <Link href="/contact" className="btn-ghost">Contact us</Link>
            </div>
          </div>
        )}

        <p className="mt-6 text-center text-sm">
          <Link href="/pricing" className="text-zinc-500 hover:text-zinc-300 underline underline-offset-2">
            Choose a different plan
          </Link>
        </p>
      </div>
    </SiteShell>
  );
}
