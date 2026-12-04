// Paddle.js (browser) loader, shared by the Subscription page checkout buttons
// and the public /checkout page.
//
// Only the CLIENT-SIDE token is ever used here. It is public by design (Paddle
// issues it for browsers); the API key, webhook secret and checkout binding
// secret never reach this module.
//
// Paddle.js is loaded and initialised once per page. Initialize() is also what
// makes Paddle.js open a checkout automatically when the URL carries
// ?_ptxn=<transaction id> (Paddle's "default payment link" flow) - with the
// inline settings passed here, that checkout opens embedded in the page.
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
  Initialize: (opts: {
    token: string;
    checkout?: { settings: InlineCheckoutSettings };
    eventCallback?: (e: PaddleEvent) => void;
  }) => void;
  Checkout: { open: (opts: Record<string, unknown>) => void; close?: () => void };
}

declare global {
  interface Window {
    Paddle?: PaddleGlobal;
  }
}

// ── Inline checkout ─────────────────────────────────────────────────────────
// Paddle renders its checkout (email, country, card) in its OWN iframe inside
// the element with class FRAME_TARGET. Card details are typed into Paddle's
// frame and never touch our page, our server or our database.
// Settings are Paddle.js v2's documented inline options.

export const FRAME_TARGET = "higgstee-checkout-frame";

export interface InlineCheckoutSettings {
  displayMode: "inline";
  frameTarget: string;
  frameInitialHeight: number;
  frameStyle: string;
  variant: "multi-page" | "one-page";
  theme: "dark" | "light";
  allowLogout?: boolean;
}

/** Inline settings matched to the site's current light/dark mode. */
export function inlineCheckoutSettings(): InlineCheckoutSettings {
  const dark = typeof document === "undefined" || document.documentElement.classList.contains("dark");
  return {
    displayMode: "inline",
    frameTarget: FRAME_TARGET,
    frameInitialHeight: 450, // Paddle's recommended minimum
    // color-scheme: light on the iframe ELEMENT matches Paddle's document, which
    // declares none. Our <html> is color-scheme: dark; when the two differ the
    // browser paints an opaque WHITE backdrop behind the frame, hiding Paddle's
    // white dark-theme text. Matching them keeps the frame transparent.
    frameStyle: "width: 100%; min-width: 312px; background-color: transparent; border: none; color-scheme: light;",
    variant: "multi-page", // "Your details" -> "Payment", as in Paddle's hosted flow
    theme: dark ? "dark" : "light",
    allowLogout: false, // the customer email is fixed to the signed-in account
  };
}

/** The subset of Paddle.js checkout event data the order summary shows. */
export interface PaddleCheckoutData {
  transaction_id?: string;
  currency_code?: string;
  customer?: { email?: string | null } | null;
  items?: {
    price_name?: string | null;
    product?: { name?: string | null; description?: string | null; image_url?: string | null } | null;
    billing_cycle?: { interval: string; frequency: number } | null;
    trial_period?: { interval: string; frequency: number } | null;
    totals?: { subtotal?: number; tax?: number; total?: number } | null;
    recurring_totals?: { subtotal?: number; tax?: number; total?: number } | null;
  }[];
  totals?: { subtotal?: number; tax?: number; discount?: number; total?: number } | null;
  recurring_totals?: { subtotal?: number; tax?: number; total?: number } | null;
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
export function loadPaddle(
  token: string,
  environment: string,
  /** Default checkout settings, e.g. inline - also used for ?_ptxn auto-open. */
  checkoutSettings?: InlineCheckoutSettings,
): Promise<PaddleGlobal> {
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
          ...(checkoutSettings ? { checkout: { settings: checkoutSettings } } : {}),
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
