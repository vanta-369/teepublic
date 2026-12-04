import type { Metadata } from "next";
import { SiteShell } from "@/components/site/SiteShell";
import { PricingSection } from "@/components/ui/pricing";

export const metadata: Metadata = { title: "Pricing" };

// One plan per billing period, all with full access. Prices in USD; every
// plan starts with the same 7-day free trial. Keep these in step with the
// prices set up in the payment provider (Paddle).
const FEATURES = [
  { text: "Full uploader access" },
  { text: "Unlimited uploads", tooltip: "No cap on the number of designs you upload" },
  { text: "Bulk queue", tooltip: "Push large batches to the extension and upload them hands-free" },
  { text: "AI listing generation", tooltip: "Titles, tags & descriptions with Gemini, using your own API key" },
  { text: "Email support" },
];

const PLANS = [
  {
    name: "1 Month",
    info: "Billed every month",
    price: 9.99,
    period: "/ month",
    features: FEATURES,
    btn: { text: "Start free trial", href: "/signup" },
  },
  {
    highlighted: true,
    name: "3 Months",
    info: "Billed every 3 months",
    price: 24.99,
    period: "/ 3 months",
    badge: "Save 17%",
    features: FEATURES,
    btn: { text: "Start free trial", href: "/signup" },
  },
  {
    name: "1 Year",
    info: "Billed every year",
    price: 99.99,
    period: "/ year",
    badge: "Save 17%",
    features: FEATURES,
    btn: { text: "Start free trial", href: "/signup" },
  },
];

const STEPS = [
  { n: "1", title: "Request access", body: "Sign up with your email to get started." },
  { n: "2", title: "Verify your email", body: "Confirm your address so we know it's you." },
  { n: "3", title: "Get approved", body: "An admin reviews and approves your account." },
  { n: "4", title: "Trial starts", body: "Your 7-day free trial begins automatically." },
];

export default function PricingPage() {
  return (
    <SiteShell>
      <PricingSection
        className="pt-16 pb-6"
        heading="Simple access, no surprises"
        description="Every plan includes the full product and starts with a 7-day free trial. Prices in USD. Cancel any time; see our refund policy for refunds."
        plans={PLANS}
      />

      <section className="mx-auto max-w-6xl px-5 pb-20">
        <div className="surface-soft p-8">
          <h2 className="text-center text-xl font-bold text-zinc-900 dark:text-zinc-100">
            How access works
          </h2>
          <div className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {STEPS.map((s) => (
              <div key={s.n} className="flex flex-col items-center text-center">
                <span className="grid h-11 w-11 place-items-center rounded-full bg-accent-500 text-base font-bold text-zinc-950">
                  {s.n}
                </span>
                <p className="mt-4 font-semibold text-zinc-900 dark:text-zinc-100">{s.title}</p>
                <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">{s.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
    </SiteShell>
  );
}
