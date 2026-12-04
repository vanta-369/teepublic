"use client";

// Inline Paddle checkout for a signed-in customer on /subscribe?plan=.
//
// Flow (unchanged from the overlay version - only the display mode differs):
//   POST /api/billing/checkout { plan }  -> the SERVER creates the Paddle
//   transaction for this user (signed user binding in custom_data, trial
//   price decided by get_my_trial_eligibility) -> Paddle.js renders that
//   transaction inline in our page -> on checkout.completed we only POLL
//   get_my_access() until the signed webhook has switched access on.
// Client-side success grants nothing.

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  inlineCheckoutSettings,
  loadPaddle,
  onPaddleEvent,
  type PaddleCheckoutData,
} from "@/lib/billing/paddleJs";
import { CheckoutLayout, FrameLoading, OrderSummary, PLAN_FALLBACK } from "@/components/billing/CheckoutLayout";
import type { SelectablePlan } from "@/lib/accessLabel";

type Phase = "creating" | "loading" | "open" | "activating" | "error";

const GIVE_UP_MS = 20_000;

export function PlanCheckout({
  plan,
  email,
  trialEligible,
  clientToken,
  environment,
}: {
  plan: SelectablePlan;
  email: string | null;
  /** Display only; the server decides which price (trial or not) is used. */
  trialEligible: boolean;
  clientToken: string;
  environment: string;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [phase, setPhase] = useState<Phase>("creating");
  const [error, setError] = useState<{ text: string; subscribed?: boolean } | null>(null);
  const [data, setData] = useState<PaddleCheckoutData | null>(null);
  const started = useRef(false);
  const loaded = useRef(false);
  const polling = useRef(false);

  const waitForAccess = useCallback(async () => {
    if (polling.current) return;
    polling.current = true;
    setPhase("activating");
    for (let i = 0; i < 30; i++) {
      const { data: a } = await supabase.rpc("get_my_access");
      if ((a as { can_access?: boolean } | null)?.can_access) {
        window.location.href = "/dashboard";
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    polling.current = false;
  }, [supabase]);

  useEffect(
    () =>
      onPaddleEvent((e) => {
        switch (e.name) {
          case "checkout.loaded":
            loaded.current = true;
            setPhase((p) => (p === "activating" ? p : "open"));
            if (e.data) setData(e.data as PaddleCheckoutData);
            break;
          case "checkout.updated":
            if (e.data) setData(e.data as PaddleCheckoutData);
            break;
          case "checkout.completed":
            void waitForAccess();
            break;
          case "checkout.error": {
            const err = e.error as { detail?: string; code?: string } | undefined;
            setError({ text: `Checkout couldn't continue${err?.detail || err?.code ? `: ${err.detail || err.code}` : "."}` });
            setPhase("error");
            break;
          }
        }
      }),
    [waitForAccess],
  );

  const start = useCallback(async () => {
    setError(null);
    setPhase("creating");
    loaded.current = false;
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
        if (d.error === "already_subscribed") {
          setError({ text: "You already have a subscription.", subscribed: true });
        } else {
          setError({
            text: `Checkout is unavailable right now. Please try again, or contact us. (${d.error ?? `HTTP ${res.status}`})`,
          });
        }
        setPhase("error");
        return;
      }
      setPhase("loading");
      const settings = inlineCheckoutSettings();
      const P = await loadPaddle(clientToken, environment, settings);
      P.Checkout.open({
        transactionId: d.transactionId,
        settings,
        ...(!d.customerKnown && email ? { customer: { email } } : {}),
      });
      setTimeout(() => {
        if (!loaded.current) {
          setError({ text: "The checkout didn't load. Check your connection or turn off your ad blocker, then try again." });
          setPhase((p) => (p === "loading" ? "error" : p));
        }
      }, GIVE_UP_MS);
    } catch (e) {
      setError({ text: (e as Error).message || "Checkout failed to load." });
      setPhase("error");
    }
  }, [clientToken, email, environment, plan]);

  // One transaction per visit (guards React's double effect in development).
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void start();
  }, [start]);

  const status =
    phase === "creating" || phase === "loading" ? (
      <FrameLoading text={phase === "creating" ? "Preparing your checkout…" : "Loading secure checkout…"} />
    ) : phase === "activating" ? (
      <div className="mb-4 rounded-lg border border-accent-500/40 bg-accent-500/10 p-4 text-sm text-zinc-700 dark:text-zinc-200">
        <p className="font-semibold">Payment details confirmed</p>
        <p className="mt-1">
          Activating your access - you&apos;ll be taken to your dashboard automatically. If nothing happens within a
          minute, <Link href="/dashboard" className="underline underline-offset-2">open the dashboard</Link>.
        </p>
      </div>
    ) : phase === "error" ? (
      <div className="grid min-h-[300px] place-items-center text-center">
        <div className="space-y-4 max-w-sm">
          <span className="chip-err">Checkout problem</span>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">{error?.text}</p>
          <div className="flex flex-wrap justify-center gap-2">
            {error?.subscribed ? (
              <Link href="/dashboard/subscription" className="btn-primary">Manage subscription</Link>
            ) : (
              <button type="button" className="btn-primary" onClick={() => void start()}>Try again</button>
            )}
            <Link href="/contact" className="btn-ghost">Contact us</Link>
          </div>
        </div>
      </div>
    ) : null;

  return (
    <CheckoutLayout
      summary={<OrderSummary data={data} fallback={PLAN_FALLBACK[plan]} trialHint={trialEligible} />}
      status={status}
      hideFrame={phase === "creating" || phase === "error"}
    />
  );
}
