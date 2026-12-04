"use client";

// Paddle "default payment link" handler for /checkout?_ptxn=txn_...
//
// Paddle.js opens the transaction's checkout by itself once it is initialised
// on a page whose URL carries _ptxn. This component loads + initialises it and
// turns Paddle's events into page states. If the overlay hasn't appeared after
// a few seconds it opens the transaction explicitly once; after that, an error.
//
// Security: the transaction was created by Paddle or by our server (with the
// signed user binding in custom_data) - this page cannot change who it belongs
// to. `checkout.completed` grants NOTHING: access is switched on only by the
// signed webhook -> paddle_apply_event() path. The page just says so.

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { loadPaddle, onPaddleEvent, type PaddleEvent } from "@/lib/billing/paddleJs";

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
  const loaded = useRef(false);
  const completed = useRef(false);

  const open = useCallback(async () => {
    setMessage(null);
    setPhase("loading");
    try {
      const P = await loadPaddle(clientToken, environment);
      P.Checkout.open({ transactionId });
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
          setPhase("open");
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

    // Initialise: Paddle.js sees ?_ptxn in the URL and opens the checkout.
    loadPaddle(clientToken, environment)
      .then((P) => {
        fallback = setTimeout(() => {
          if (!loaded.current) P.Checkout.open({ transactionId });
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

  const view: Record<Phase, { chip: string; chipClass: string; title: string; body: React.ReactNode }> = {
    loading: {
      chip: "Secure checkout",
      chipClass: "chip-mute",
      title: "Opening checkout…",
      body: "Loading Paddle's secure payment form. This takes a moment.",
    },
    open: {
      chip: "Secure checkout",
      chipClass: "chip-mute",
      title: "Complete your payment",
      body: "Finish in the payment form. Payments are processed by Paddle.com, our Merchant of Record.",
    },
    closed: {
      chip: "Checkout closed",
      chipClass: "chip-warn",
      title: "Your payment isn't finished",
      body: "You closed the checkout before paying. You haven't been charged.",
    },
    completed: {
      chip: "Payment received",
      chipClass: "chip-ok",
      title: "Thank you!",
      body: "Paddle is confirming your payment. Your access updates automatically within a minute - you'll also get a receipt by email.",
    },
    error: {
      chip: "Checkout problem",
      chipClass: "chip-err",
      title: "We couldn't open this payment",
      body: message ?? "Something went wrong. Please try again.",
    },
  };
  const v = view[phase];

  return (
    <div className="surface p-7 text-center space-y-5">
      <div className="space-y-2">
        <span className={v.chipClass}>{v.chip}</span>
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">{v.title}</h1>
        <p className="text-sm text-zinc-400">{v.body}</p>
      </div>
      <div className="flex flex-wrap gap-2 justify-center pt-1">
        {(phase === "closed" || phase === "error") && (
          <button type="button" className="btn-primary" onClick={open}>
            {phase === "closed" ? "Return to checkout" : "Try again"}
          </button>
        )}
        {phase === "completed" ? (
          <Link href="/dashboard/subscription" className="btn-primary">Go to my subscription</Link>
        ) : (
          <Link href="/contact" className="btn-ghost">Contact us</Link>
        )}
      </div>
    </div>
  );
}
