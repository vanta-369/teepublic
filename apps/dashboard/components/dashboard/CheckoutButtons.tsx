"use client";

// Paddle checkout on the Subscription page. Visual language is the page's own
// (btn-primary / btn-ghost, same text styles) - this only makes the buttons work.
//
// Flow: POST /api/billing/checkout { plan } -> the SERVER creates the Paddle
// transaction for the signed-in user (bound + trial decided there) -> open
// Paddle.js on that transaction -> on checkout.completed, poll get_my_access()
// until the webhook has activated the account, then go to the dashboard.

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { loadPaddle, onPaddleEvent } from "@/lib/billing/paddleJs";

type Plan = "pro_monthly" | "pro_quarterly" | "pro_yearly";

// Keep in step with app/pricing/page.tsx and the Paddle prices.
const PLANS: { plan: Plan; label: string }[] = [
  { plan: "pro_monthly", label: "Monthly · $9.99" },
  { plan: "pro_quarterly", label: "3 months · $24.99" },
  { plan: "pro_yearly", label: "Yearly · $99.99" },
];

export function CheckoutButtons({
  clientToken,
  environment,
  email,
  trialEligible,
  selectedPlan = null,
  autoStart = false,
}: {
  clientToken: string | null;
  environment: string;
  email: string | null;
  /** From get_my_trial_eligibility(); only changes the wording - the server picks the price. */
  trialEligible: boolean;
  /** Plan chosen on /pricing (URL or saved at signup); highlighted. */
  selectedPlan?: Plan | null;
  /** Fresh click from /pricing: open that plan's checkout once on load. */
  autoStart?: boolean;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [busy, setBusy] = useState<Plan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const polling = useRef(false);

  const waitForAccess = useCallback(async () => {
    if (polling.current) return;
    polling.current = true;
    setActivating(true);
    for (let i = 0; i < 30; i++) {
      const { data } = await supabase.rpc("get_my_access");
      if ((data as { can_access?: boolean } | null)?.can_access) {
        window.location.href = "/dashboard";
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    polling.current = false;
  }, [supabase]);

  // Completion only starts polling the SERVER for access; it grants nothing.
  useEffect(
    () => onPaddleEvent((e) => {
      if (e.name === "checkout.completed") void waitForAccess();
    }),
    [waitForAccess],
  );

  // Warm the script so the first click opens quickly.
  useEffect(() => {
    if (clientToken) loadPaddle(clientToken, environment).catch(() => {});
  }, [clientToken, environment]);

  async function start(plan: Plan) {
    if (!clientToken) return;
    setBusy(plan);
    setError(null);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan }),
      });
      const d = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        transactionId?: string;
        customerKnown?: boolean;
      };
      if (!res.ok || !d.ok || !d.transactionId) {
        setError(
          d.error === "already_subscribed"
            ? "You already have a subscription. Reload this page to manage it."
            : `Checkout is unavailable right now. Please try again, or contact us. (${d.error ?? `HTTP ${res.status}`})`,
        );
        return;
      }
      const P = await loadPaddle(clientToken, environment);
      P.Checkout.open({
        transactionId: d.transactionId,
        ...(!d.customerKnown && email ? { customer: { email } } : {}),
      });
    } catch (e) {
      setError((e as Error).message || "Checkout failed to open.");
    } finally {
      setBusy(null);
    }
  }

  // A plan picked on /pricing opens its checkout once. The ?plan= is then
  // removed from the URL so a reload doesn't reopen it.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoStart || !selectedPlan || !clientToken || autoStarted.current) return;
    autoStarted.current = true;
    const url = new URL(window.location.href);
    url.searchParams.delete("plan");
    window.history.replaceState(null, "", url.toString());
    void start(selectedPlan);
    // start() is stable enough for a one-shot; the ref guards re-runs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart, selectedPlan, clientToken]);

  if (activating) {
    return (
      <p className="mt-5 text-sm text-zinc-500 dark:text-zinc-400">
        Payment received - activating your access. This page will continue on its own; if it doesn&apos;t
        within a minute, reload it.
      </p>
    );
  }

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
          <button
            key={p.plan}
            type="button"
            className={!selectedPlan || selectedPlan === p.plan ? "btn-primary" : "btn-ghost"}
            disabled={busy !== null}
            onClick={() => start(p.plan)}
          >
            {busy === p.plan ? "Opening…" : p.label}
          </button>
        ))}
        <Link href="/pricing" className="btn-ghost">View pricing</Link>
      </div>
      {error && <p className="mt-3 text-sm text-danger-500">{error}</p>}
    </>
  );
}
