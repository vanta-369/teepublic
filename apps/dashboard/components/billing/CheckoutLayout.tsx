"use client";

// Layout + order summary shared by the two inline-checkout pages:
//   /subscribe?plan=   (PlanCheckout - signed-in customer picks a plan)
//   /checkout?_ptxn=   (PaymentLinkCheckout - Paddle's default payment link)
//
// Left: our summary of what is being bought, filled from Paddle.js checkout
// events (product, billing cycle, trial, totals incl. tax in the customer's
// currency), with the plan's list price as a placeholder until they arrive.
// Right: the element Paddle renders its inline checkout iframe into. Card
// details are entered in Paddle's frame only - nothing here sees them.

import Image from "next/image";
import { CircleCheck, Lock } from "lucide-react";
import { FRAME_TARGET, type PaddleCheckoutData } from "@/lib/billing/paddleJs";

export type Cycle = { interval: string; frequency: number };

export interface PlanFallback {
  name: string;
  price: number;
  cycle: Cycle;
}

// Keep in step with app/pricing/page.tsx and the Paddle prices.
export const PLAN_FALLBACK: Record<"pro_monthly" | "pro_quarterly" | "pro_yearly", PlanFallback> = {
  pro_monthly: { name: "Higgstee - 1 Month", price: 9.99, cycle: { interval: "month", frequency: 1 } },
  pro_quarterly: { name: "Higgstee - 3 Months", price: 24.99, cycle: { interval: "month", frequency: 3 } },
  pro_yearly: { name: "Higgstee - 1 Year", price: 99.99, cycle: { interval: "year", frequency: 1 } },
};

// Same promises as the pricing page's feature list.
const FEATURES = ["Full uploader access", "Unlimited uploads", "Bulk queue", "AI listing generation", "Email support", "Cancel anytime"];

function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

function per(c: Cycle): string {
  const unit = c.frequency === 1 ? c.interval : `${c.frequency} ${c.interval}s`;
  return `/${unit}`;
}

function span(c: Cycle): string {
  return `${c.frequency} ${c.interval}${c.frequency === 1 ? "" : "s"}`;
}

function addPeriod(from: Date, c: Cycle): Date {
  const d = new Date(from);
  const n = c.frequency;
  if (c.interval === "day") d.setDate(d.getDate() + n);
  else if (c.interval === "week") d.setDate(d.getDate() + 7 * n);
  else if (c.interval === "month") d.setMonth(d.getMonth() + n);
  else if (c.interval === "year") d.setFullYear(d.getFullYear() + n);
  return d;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

export function OrderSummary({
  data,
  fallback,
  trialHint,
}: {
  /** Latest checkout.loaded / checkout.updated data from Paddle.js. */
  data: PaddleCheckoutData | null;
  /** Shown until Paddle reports the real item (null on payment links). */
  fallback: PlanFallback | null;
  /** Before Paddle loads: whether the server is expected to apply the trial. */
  trialHint: boolean;
}) {
  const item = data?.items?.[0];
  const currency = data?.currency_code ?? "USD";
  const name = item?.product?.name ?? fallback?.name ?? null;
  const cycle = item?.billing_cycle ?? fallback?.cycle ?? null;
  const trial: Cycle | null = data ? item?.trial_period ?? null : trialHint ? { interval: "day", frequency: 7 } : null;
  const recurring = num(item?.recurring_totals?.total) ?? num(data?.recurring_totals?.total) ?? fallback?.price ?? null;
  const dueToday = num(data?.totals?.total);
  const tax = num(data?.totals?.tax);
  const firstPayment = trial ? addPeriod(new Date(), trial) : new Date();

  return (
    <div className="space-y-6">
      {trial && (
        <span className="chip-info !text-sm !px-3.5 !py-1.5">
          {trial.frequency}-{trial.interval} free trial
        </span>
      )}

      <div className="flex items-start gap-4">
        <Image src="/higgstee-mark.png" alt="" width={56} height={56} className="h-14 w-14 shrink-0 rounded-xl" />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-zinc-900 dark:text-zinc-100">
            {name ?? <span className="inline-block h-4 w-40 animate-pulse rounded bg-ink-700" />}
          </p>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">Full access to all Higgstee tools</p>
        </div>
        {recurring !== null && cycle && (
          <div className="text-right">
            <p className="font-semibold text-zinc-900 dark:text-zinc-100 whitespace-nowrap">
              {money(recurring, currency)}
              <span className="text-sm font-medium text-zinc-500 dark:text-zinc-400">{per(cycle)}</span>
            </p>
            <p className="mt-1 text-xs text-zinc-500">{data ? (tax ? "incl. tax" : "") : "before tax"}</p>
          </div>
        )}
      </div>

      <ul className="space-y-2.5">
        {FEATURES.map((f) => (
          <li key={f} className="flex items-center gap-2.5 text-sm text-zinc-700 dark:text-zinc-300">
            <CircleCheck className="h-[18px] w-[18px] shrink-0 text-accent-600 dark:text-accent-400" aria-hidden />
            {f}
          </li>
        ))}
      </ul>

      <dl className="space-y-2.5 border-t border-ink-700 pt-5 text-sm">
        {trial && (
          <div className="flex justify-between gap-4">
            <dt className="text-zinc-500 dark:text-zinc-400">Trial period</dt>
            <dd className="font-semibold text-accent-600 dark:text-accent-400">{span(trial)}</dd>
          </div>
        )}
        {cycle && (
          <div className="flex justify-between gap-4">
            <dt className="text-zinc-500 dark:text-zinc-400">Billed</dt>
            <dd className="text-zinc-900 dark:text-zinc-100">every {span(cycle)}</dd>
          </div>
        )}
        <div className="flex justify-between gap-4">
          <dt className="text-zinc-500 dark:text-zinc-400">{trial ? "First payment" : "Next payment"}</dt>
          <dd className="text-zinc-900 dark:text-zinc-100">
            {(trial ? firstPayment : cycle ? addPeriod(new Date(), cycle) : firstPayment).toLocaleDateString("en-US", {
              day: "numeric",
              month: "short",
              year: "numeric",
            })}
          </dd>
        </div>
        {tax !== null && tax > 0 && (
          <div className="flex justify-between gap-4">
            <dt className="text-zinc-500 dark:text-zinc-400">Tax</dt>
            <dd className="text-zinc-900 dark:text-zinc-100">{money(tax, currency)}</dd>
          </div>
        )}
      </dl>

      <div className="flex items-baseline justify-between gap-4 border-t border-ink-700 pt-5">
        <span className="font-semibold text-zinc-900 dark:text-zinc-100">Amount due today</span>
        <span className="text-2xl font-bold text-accent-600 dark:text-accent-400">
          {dueToday !== null ? money(dueToday, currency) : trial ? money(0, currency) : "—"}
        </span>
      </div>
      {trial && (
        <p className="text-xs text-zinc-500">
          You won&apos;t be charged during the trial. Cancel before it ends and you pay nothing.
        </p>
      )}
    </div>
  );
}

/** Two panels: summary left, Paddle's inline frame right. Stacks on mobile. */
export function CheckoutLayout({
  summary,
  status,
  hideFrame = false,
}: {
  summary: React.ReactNode;
  /** Loading / error / success content shown above (or instead of) the frame. */
  status?: React.ReactNode;
  hideFrame?: boolean;
}) {
  return (
    <>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] items-start">
        <section className="surface p-6 sm:p-8" aria-label="Order summary">
          {summary}
        </section>
        <section className="surface p-4 sm:p-6" aria-label="Payment">
          {status}
          {/* Paddle injects its checkout iframe here. Always mounted so it exists before Checkout.open(). */}
          <div className={`${FRAME_TARGET} ${hideFrame ? "hidden" : ""}`} />
          <p className="mt-4 flex items-center justify-center gap-2 text-xs text-zinc-500">
            <Lock className="h-3.5 w-3.5" aria-hidden />
            Secure payment powered by Paddle - card details never reach Higgstee.
          </p>
        </section>
      </div>
      <p className="mt-6 text-center text-xs text-zinc-500">
        This order process is conducted by our online reseller &amp; Merchant of Record, Paddle.com, who also handles
        order-related inquiries and returns.
      </p>
    </>
  );
}

export function FrameLoading({ text = "Loading secure checkout…" }: { text?: string }) {
  return (
    <div className="grid min-h-[450px] place-items-center text-sm text-zinc-500 dark:text-zinc-400">
      <div className="flex flex-col items-center gap-3">
        <span className="h-6 w-6 animate-spin rounded-full border-2 border-ink-600 border-t-accent-500" aria-hidden />
        {text}
      </div>
    </div>
  );
}
