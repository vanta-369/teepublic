"use client";

// Plan buttons on the Subscription page. Visual language is the page's own
// (btn-primary / btn-ghost, same text styles).
//
// Each plan goes to /subscribe?plan=, Higgstee's payment page, where the
// server creates the Paddle transaction and Paddle's checkout is embedded
// inline. A plan picked on /pricing (?plan= on this page) goes there directly.

import Link from "next/link";
import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

type Plan = "pro_monthly" | "pro_quarterly" | "pro_yearly";

// Keep in step with app/pricing/page.tsx and the Paddle prices.
const PLANS: { plan: Plan; label: string }[] = [
  { plan: "pro_monthly", label: "Monthly · $9.99" },
  { plan: "pro_quarterly", label: "3 months · $24.99" },
  { plan: "pro_yearly", label: "Yearly · $99.99" },
];

const checkoutHref = (plan: Plan) => `/subscribe?plan=${plan}`;

export function CheckoutButtons({
  clientToken,
  trialEligible,
  selectedPlan = null,
  autoStart = false,
}: {
  clientToken: string | null;
  /** From get_my_trial_eligibility(); only changes the wording - the server picks the price. */
  trialEligible: boolean;
  /** Plan chosen on /pricing (URL or saved at signup); highlighted. */
  selectedPlan?: Plan | null;
  /** Fresh click from /pricing: continue to that plan's payment page. */
  autoStart?: boolean;
}) {
  const router = useRouter();
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoStart || !selectedPlan || !clientToken || autoStarted.current) return;
    autoStarted.current = true;
    router.replace(checkoutHref(selectedPlan));
  }, [autoStart, selectedPlan, clientToken, router]);

  if (!clientToken) {
    return (
      <div className="mt-5 flex flex-wrap gap-2">
        <Link href="/contact" className="btn-primary">Contact to upgrade</Link>
        <Link href="/pricing" className="btn-ghost">View pricing</Link>
      </div>
    );
  }

  return (
    <>
      {trialEligible && (
        <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
          You&apos;re eligible for a 7-day free trial. It starts when you enter your payment details
          at checkout; your card is first charged when the trial ends - cancel before then and you pay nothing.
        </p>
      )}
      <div className="mt-5 flex flex-wrap gap-2">
        {PLANS.map((p) => (
          <Link
            key={p.plan}
            href={checkoutHref(p.plan)}
            className={!selectedPlan || selectedPlan === p.plan ? "btn-primary" : "btn-ghost"}
          >
            {p.label}
          </Link>
        ))}
        <Link href="/pricing" className="btn-ghost">View pricing</Link>
      </div>
    </>
  );
}
