"use client";

// Paddle "default payment link" handler for /checkout?_ptxn=txn_...
//
// Paddle.js opens the transaction's checkout by itself once it is initialised
// on a page whose URL carries _ptxn. We initialise it with INLINE default
// settings, so that checkout renders embedded in this page (no overlay). If it
// hasn't appeared after a few seconds it is opened explicitly once; after
// that, an error.
//
// Security: the transaction was created by Paddle or by our server (with the
// signed user binding in custom_data) - this page cannot change who it belongs
// to. Card details are entered in Paddle's frame only. `checkout.completed`
// grants NOTHING: access is switched on only by the signed webhook ->
// paddle_apply_event() path. The page just says so.

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  inlineCheckoutSettings,
  loadPaddle,
  onPaddleEvent,
  type PaddleCheckoutData,
  type PaddleEvent,
} from "@/lib/billing/paddleJs";
import { CheckoutLayout, FrameLoading, OrderSummary } from "@/components/billing/CheckoutLayout";

type Phase = "loading" | "open" | "closed" | "completed" | "error";

const FALLBACK_OPEN_MS = 5_000;
const GIVE_UP_MS = 15_000;

function errorText(e: PaddleEvent): string {
  const err = e.error as { detail?: string; code?: string } | undefined;
  const detail = err?.detail || err?.code;
  return detail
    ? `Checkout couldn't continue: ${detail}`
    : "This payment link can't be opened. It may have expired, been paid already, or been cancelled.";
}

export function PaymentLinkCheckout({
  transactionId,
  clientToken,
  environment,
}: {
  transactionId: string;
  clientToken: string;
  environment: string;
}) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [message, setMessage] = useState<string | null>(null);
  const [data, setData] = useState<PaddleCheckoutData | null>(null);
  const loaded = useRef(false);
  const completed = useRef(false);

  const open = useCallback(async () => {
    setMessage(null);
    setPhase("loading");
    try {
      const settings = inlineCheckoutSettings();
      const P = await loadPaddle(clientToken, environment, settings);
      P.Checkout.open({ transactionId, settings });
    } catch (e) {
      setMessage((e as Error).message);
      setPhase("error");
    }
  }, [clientToken, environment, transactionId]);

  useEffect(() => {
    const off = onPaddleEvent((e) => {
      switch (e.name) {
        case "checkout.loaded":
          loaded.current = true;
          if (e.data) setData(e.data as PaddleCheckoutData);
          if (!completed.current) setPhase("open");
          break;
        case "checkout.updated":
          if (e.data) setData(e.data as PaddleCheckoutData);
          break;
        case "checkout.completed":
          completed.current = true;
          setPhase("completed");
          break;
        case "checkout.closed":
          if (!completed.current) setPhase("closed");
          break;
        case "checkout.error":
          setMessage(errorText(e));
          setPhase("error");
          break;
      }
    });

    let fallback: ReturnType<typeof setTimeout> | undefined;
    let giveUp: ReturnType<typeof setTimeout> | undefined;

    // Initialise with inline defaults: Paddle.js sees ?_ptxn in the URL and
    // opens the checkout inside this page's frame target.
    const settings = inlineCheckoutSettings();
    loadPaddle(clientToken, environment, settings)
      .then((P) => {
        fallback = setTimeout(() => {
          if (!loaded.current) P.Checkout.open({ transactionId, settings });
        }, FALLBACK_OPEN_MS);
        giveUp = setTimeout(() => {
          if (!loaded.current) {
            setMessage("The checkout didn't open. Check your connection or turn off your ad blocker, then try again.");
            setPhase("error");
          }
        }, GIVE_UP_MS);
      })
      .catch((e: Error) => {
        setMessage(e.message);
        setPhase("error");
      });

    return () => {
      off();
      clearTimeout(fallback);
      clearTimeout(giveUp);
    };
  }, [clientToken, environment, transactionId]);

  const notice = (chip: string, chipClass: string, title: string, body: React.ReactNode, actions: React.ReactNode) => (
    <div className="grid min-h-[300px] place-items-center text-center">
      <div className="space-y-4 max-w-sm">
        <span className={chipClass}>{chip}</span>
        <h2 className="text-xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">{title}</h2>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">{body}</p>
        <div className="flex flex-wrap justify-center gap-2">{actions}</div>
      </div>
    </div>
  );

  const status =
    phase === "loading" ? (
      <FrameLoading />
    ) : phase === "completed" ? (
      <div className="mb-4 rounded-lg border border-accent-500/40 bg-accent-500/10 p-4 text-sm text-zinc-700 dark:text-zinc-200">
        <p className="font-semibold">Thank you!</p>
        <p className="mt-1">
          Paddle is confirming your payment. Your access updates automatically within a minute - you&apos;ll also get a
          receipt by email. <Link href="/dashboard/subscription" className="underline underline-offset-2">Go to my subscription</Link>
        </p>
      </div>
    ) : phase === "closed" ? (
      notice("Checkout closed", "chip-warn", "Your payment isn't finished", "You closed the checkout before paying. You haven't been charged.", (
        <>
          <button type="button" className="btn-primary" onClick={open}>Return to checkout</button>
          <Link href="/contact" className="btn-ghost">Contact us</Link>
        </>
      ))
    ) : phase === "error" ? (
      notice("Checkout problem", "chip-err", "We couldn't open this payment", message ?? "Something went wrong. Please try again.", (
        <>
          <button type="button" className="btn-primary" onClick={open}>Try again</button>
          <Link href="/contact" className="btn-ghost">Contact us</Link>
        </>
      ))
    ) : null;

  return (
    <CheckoutLayout
      summary={<OrderSummary data={data} fallback={null} trialHint={false} />}
      status={status}
      hideFrame={phase === "closed" || phase === "error"}
    />
  );
}
