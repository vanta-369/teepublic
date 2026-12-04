// /checkout - Paddle's "Default payment link".
//
// Paddle sends customers here as /checkout?_ptxn=txn_... (payment links,
// invoices, "update payment method" emails). Public: no sign-in needed, the
// transaction already exists at Paddle and its owner is fixed there (and, for
// our own checkouts, by the server-signed binding in custom_data).
//
//   no _ptxn            -> redirect to /pricing
//   malformed _ptxn     -> "invalid link" message (Paddle.js is not loaded)
//   valid _ptxn         -> Paddle.js initialised, checkout opens automatically,
//                          embedded inline in this page (no overlay)
//
// Only the public client-side token and the environment name reach the
// browser. Access is never granted from here; the signed webhook does that.

import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { SiteShell } from "@/components/site/SiteShell";
import { PaymentLinkCheckout } from "@/components/site/PaymentLinkCheckout";
import { TRANSACTION_ID_RE } from "@/lib/billing/paddleJs";

export const metadata: Metadata = {
  title: "Checkout",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <div className="surface p-7 text-center space-y-5">
      <div className="space-y-2">
        <span className="chip-err">Checkout problem</span>
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">{title}</h1>
        <p className="text-sm text-zinc-400">{body}</p>
      </div>
      <div className="flex flex-wrap gap-2 justify-center pt-1">
        <Link href="/pricing" className="btn-primary">View pricing</Link>
        <Link href="/contact" className="btn-ghost">Contact us</Link>
      </div>
    </div>
  );
}

export default async function CheckoutPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const raw = params._ptxn;
  const ptxn = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!ptxn) redirect("/pricing");

  const clientToken = process.env.PADDLE_CLIENT_TOKEN ?? "";
  const environment = process.env.PADDLE_ENVIRONMENT === "sandbox" ? "sandbox" : "production";

  return (
    <SiteShell>
      {!TRANSACTION_ID_RE.test(ptxn) || !clientToken ? (
        <div className="min-h-[60vh] grid place-items-center px-4 py-16">
          <div className="w-full max-w-lg">
          {!TRANSACTION_ID_RE.test(ptxn) ? (
            <Notice
              title="This payment link isn't valid"
              body="The link is incomplete or has been changed. Open it again from your email, or choose a plan on our pricing page."
            />
          ) : (
            <Notice
              title="Checkout is unavailable right now"
              body="Online payment is temporarily unavailable. Please try again later or contact us."
            />
          )}
          <p className="mt-5 text-center text-xs text-zinc-500">
            Our order process is conducted by our online reseller Paddle.com, the Merchant of Record for all our orders.
          </p>
          </div>
        </div>
      ) : (
        <div className="mx-auto max-w-6xl px-5 pt-12 pb-16">
          <div className="mb-10 text-center">
            <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-zinc-900 dark:text-zinc-100">
              Complete your <span className="text-accent-600 dark:text-accent-400">payment</span>
            </h1>
            <p className="mt-3 text-base sm:text-lg text-zinc-500 dark:text-zinc-400">
              Payments are processed securely by Paddle.com, our Merchant of Record.
            </p>
          </div>
          <PaymentLinkCheckout transactionId={ptxn} clientToken={clientToken} environment={environment} />
        </div>
      )}
    </SiteShell>
  );
}
