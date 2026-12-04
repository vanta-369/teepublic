import type { Metadata } from "next";
import Link from "next/link";
import { getMyAccess } from "@/lib/access.server";
import { createClient } from "@/lib/supabase/server";
import { DashHeader, Card } from "@/components/dashboard/DashBits";
import { CheckoutButtons } from "@/components/dashboard/CheckoutButtons";
import { getSubscription, paddleConfigured } from "@/lib/billing/paddleApi";

export const metadata: Metadata = { title: "Subscription" };
export const dynamic = "force-dynamic";

const PLAN_LABEL: Record<string, string> = {
  none: "No plan",
  trial: "Free trial",
  pro_monthly: "Pro (monthly)",
  pro_quarterly: "Pro (3 months)",
  pro_yearly: "Pro (yearly)",
};

const LIVE = ["trialing", "active", "past_due", "paused"];

interface SubRow {
  provider: string;
  provider_subscription_id: string | null;
  status: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  trial_end: string | null;
}

function fmt(d: string | null | undefined): string | null {
  return d ? new Date(d).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : null;
}

export default async function SubscriptionPage() {
  const access = await getMyAccess();
  const supabase = await createClient();

  const status = access?.status ?? "trialing";
  const plan = access?.plan ?? "none";
  const trialEnd = access?.trial_end ?? null;
  const daysLeft = trialEnd
    ? Math.max(0, Math.ceil((new Date(trialEnd).getTime() - Date.now()) / 86_400_000))
    : null;

  // The caller's own rows (RLS: own only; filtered explicitly for admins).
  const { data: rows } = access
    ? await supabase
        .from("subscriptions")
        .select("provider, provider_subscription_id, status, current_period_end, cancel_at_period_end, trial_end")
        .eq("user_id", access.user_id)
        .order("created_at", { ascending: false })
    : { data: [] };
  const subs = (rows ?? []) as SubRow[];
  const paddleSub = subs.find((s) => s.provider === "paddle" && LIVE.includes(s.status)) ?? null;
  const manual = subs.find(
    (s) => s.provider === "manual" && s.status === "active" &&
      (!s.current_period_end || new Date(s.current_period_end).getTime() > Date.now()),
  ) ?? null;

  // Paddle's own customer links (update card / cancel) - fetched live, never stored.
  let urls: { update_payment_method: string | null; cancel: string } | null = null;
  if (paddleSub?.provider_subscription_id && paddleConfigured()) {
    try {
      urls = (await getSubscription(paddleSub.provider_subscription_id)).management_urls ?? null;
    } catch {
      urls = null;
    }
  }

  const { data: eligible } = paddleSub ? { data: false } : await supabase.rpc("get_my_trial_eligibility");
  const planLabel =
    plan === "none" && (status === "active" || status === "trialing") ? "Complimentary access" : PLAN_LABEL[plan] ?? plan;

  return (
    <>
      <DashHeader title="Subscription" subtitle="Your current plan and access status." />

      <div className="grid gap-4 sm:grid-cols-2 mb-6">
        <Card>
          <p className="label">Current plan</p>
          <p className="mt-2 text-2xl font-bold text-zinc-900 dark:text-zinc-100">{planLabel}</p>
        </Card>
        <Card>
          <p className="label">Status</p>
          <p className="mt-2 text-2xl font-bold text-zinc-900 dark:text-zinc-100 capitalize">
            {status.replace("_", " ")}
          </p>
          {status === "trialing" && daysLeft !== null && (
            <p className="mt-1 text-sm text-warn-600 dark:text-warn-500">{daysLeft} days left in your trial</p>
          )}
        </Card>
      </div>

      {paddleSub ? (
        <Card>
          <h2 className="font-semibold text-zinc-900 dark:text-zinc-100">Your subscription</h2>
          <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
            {paddleSub.status === "trialing" &&
              <>Free trial until {fmt(paddleSub.trial_end ?? paddleSub.current_period_end)}. Your first charge is on that date. </>}
            {paddleSub.status === "active" && !paddleSub.cancel_at_period_end &&
              <>Renews on {fmt(paddleSub.current_period_end)}. </>}
            {paddleSub.cancel_at_period_end &&
              <>Cancels on {fmt(paddleSub.current_period_end)} - you keep access until then and won&apos;t be charged again. </>}
            {paddleSub.status === "past_due" &&
              <>Your last payment didn&apos;t go through. Update your payment method to restore access. </>}
            {paddleSub.status === "paused" && <>Your subscription is paused. Contact us to resume it. </>}
            Payments are handled by Paddle.com.
          </p>
          <div className="mt-5 flex flex-wrap gap-2">
            {urls?.update_payment_method && (
              <a href={urls.update_payment_method} className="btn-primary" target="_blank" rel="noopener noreferrer">
                Update payment method
              </a>
            )}
            {urls?.cancel && !paddleSub.cancel_at_period_end && paddleSub.status !== "paused" && (
              <a href={urls.cancel} className="btn-ghost" target="_blank" rel="noopener noreferrer">
                Cancel subscription
              </a>
            )}
            <Link href="/contact" className="btn-ghost">Contact us</Link>
          </div>
        </Card>
      ) : (
        <Card>
          <h2 className="font-semibold text-zinc-900 dark:text-zinc-100">Upgrade to Pro</h2>
          <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
            {manual
              ? <>You have complimentary access{manual.current_period_end ? <> until {fmt(manual.current_period_end)}</> : null}. You can subscribe at any time.</>
              : <>Choose a plan. Every plan includes the full product. Prices in USD; cancel any time.</>}
          </p>
          <CheckoutButtons
            clientToken={process.env.PADDLE_CLIENT_TOKEN ?? null}
            environment={process.env.PADDLE_ENVIRONMENT === "sandbox" ? "sandbox" : "production"}
            email={access?.email ?? null}
            trialEligible={eligible === true}
          />
        </Card>
      )}
    </>
  );
}
