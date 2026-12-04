// Paddle.js (browser) loader, shared by the Subscription page checkout buttons
// and the public /checkout page.
//
// Only the CLIENT-SIDE token is ever used here. It is public by design (Paddle
// issues it for browsers); the API key, webhook secret and checkout binding
// secret never reach this module.
//
// Paddle.js is loaded and initialised once per page. Initialize() is also what
// makes Paddle.js open a checkout automatically when the URL carries
// ?_ptxn=<transaction id> (Paddle's "default payment link" flow).
//
// Nothing here grants access. A `checkout.completed` event only tells the UI
// what to say; access is switched on by the signed webhook -> database path.

export interface PaddleEvent {
  name?: string;
  data?: unknown;
  error?: { detail?: string; code?: string } | unknown;
}

export interface PaddleGlobal {
  Environment: { set: (env: string) => void };
  Initialize: (opts: { token: string; eventCallback?: (e: PaddleEvent) => void }) => void;
  Checkout: { open: (opts: Record<string, unknown>) => void; close?: () => void };
}

declare global {
  interface Window {
    Paddle?: PaddleGlobal;
  }
}

export const PADDLE_JS_URL = "https://cdn.paddle.com/paddle/v2/paddle.js";

const listeners = new Set<(e: PaddleEvent) => void>();
let ready: Promise<PaddleGlobal> | null = null;

/** Subscribe to Paddle.js events. Returns an unsubscribe function. */
export function onPaddleEvent(fn: (e: PaddleEvent) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * Load + initialise Paddle.js once. `environment` is "sandbox" or anything
 * else for live. Rejects if the script cannot load (offline, ad blocker).
 */
export function loadPaddle(token: string, environment: string): Promise<PaddleGlobal> {
  if (ready) return ready;
  ready = new Promise<PaddleGlobal>((resolve, reject) => {
    const init = () => {
      const P = window.Paddle;
      if (!P) {
        ready = null;
        return reject(new Error("Paddle failed to load"));
      }
      try {
        if (environment === "sandbox") P.Environment.set("sandbox");
        P.Initialize({
          token,
          eventCallback: (e) => listeners.forEach((fn) => fn(e)),
        });
        resolve(P);
      } catch (err) {
        ready = null;
        reject(err instanceof Error ? err : new Error("Paddle failed to initialise"));
      }
    };
    if (window.Paddle) return init();
    const s = document.createElement("script");
    s.src = PADDLE_JS_URL;
    s.async = true;
    s.onload = init;
    s.onerror = () => {
      ready = null;
      s.remove();
      reject(new Error("Could not load the checkout. Check your connection or turn off your ad blocker, then try again."));
    };
    document.head.appendChild(s);
  });
  return ready;
}

/** Paddle transaction ids: "txn_" + lowercase alphanumerics. */
export const TRANSACTION_ID_RE = /^txn_[a-z0-9]{10,40}$/;
