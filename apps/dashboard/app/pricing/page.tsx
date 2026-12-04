import type { Metadata } from "next";
import { SiteShell } from "@/components/site/SiteShell";
import { PricingSection } from "@/components/ui/pricing";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Pricing" };
// Reads the visitor's session to decide whether to advertise the trial.
export const dynamic = "force-dynamic";

// One plan per billing period, all with full access. Prices in USD. Keep these
// in step with the prices set up in Paddle.
//
// The 7-day free trial is for first-time customers only (one per person,
// migration 0016) and starts when payment details are entered at checkout.
// It is advertised only where it can apply: to signed-out visitors (as "for
// new customers") and to signed-in users get_my_trial_eligibility() approves.
// This is presentation only - the checkout API decides the actual price.
type TrialOffer = "signed_out" | "eligible" | "ineligible";

async function trialOffer(): Promise<TrialOffer> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return "signed_out";
  const { data } = await supabase.rpc("get_my_trial_eligibility");
  return data === true ? "eligible" : "ineligible";
}
const FEATURES = [
  { text: "Full uploader access" },
  { text: "Unlimited uploads", tooltip: "No cap on the number of designs you upload" },
  { text: "Bulk queue", tooltip: "Push large batches to the extension and upload them hands-free" },
  { text: "AI listing generation", tooltip: "Titles, tags & descriptions with Gemini, using your own API key" },
  { text: "Email support" },
];

// Each button goes to /start, which sends signed-out visitors to signup and
// signed-in ones to checkout - with the plan preserved either way.
function plans(offer: TrialOffer) {
  const text = offer === "ineligible" ? "Subscribe" : "Start free trial";
  return [
    {
      name: "1 Month",
      info: "Billed every month",
      price: 9.99,
      period: "/ month",
      features: FEATURES,
      btn: { text, href: "/start?plan=pro_monthly" },
    },
    {
      highlighted: true,
      name: "3 Months",
      info: "Billed every 3 months",
      price: 24.99,
      period: "/ 3 months",
      badge: "Save 17%",
      features: FEATURES,
      btn: { text, href: "/start?plan=pro_quarterly" },
    },
    {
      name: "1 Year",
      info: "Billed every year",
      price: 99.99,
      period: "/ year",
      badge: "Save 17%",
      features: FEATURES,
      btn: { text, href: "/start?plan=pro_yearly" },
    },
  ];
}

function steps(offer: TrialOffer) {
  return [
    { n: "1", title: "Request access", body: "Sign up with your email to get started." },
    { n: "2", title: "Verify your email", body: "Confirm your address so we know it's you." },
    { n: "3", title: "Get approved", body: "An admin reviews and approves your account." },
    offer === "ineligible"
      ? { n: "4", title: "Choose a plan", body: "Subscribe at checkout to start using Higgstee." }
      : { n: "4", title: "Start your trial", body: "Choose a plan and enter payment details at checkout - your 7-day free trial starts then." },
  ];
}

const DESCRIPTION: Record<TrialOffer, string> = {
  signed_out:
    "Every plan includes the full product. New customers get a 7-day free trial, which starts when you enter payment details at checkout. Prices in USD. Cancel any time; see our refund policy for refunds.",
  eligible:
    "Every plan includes the full product, and you're eligible for a 7-day free trial - it starts when you enter payment details at checkout. Prices in USD. Cancel any time; see our refund policy for refunds.",
  ineligible:
    "Every plan includes the full product. Prices in USD. Cancel any time; see our refund policy for refunds.",
};

export default async function PricingPage() {
  const offer = await trialOffer();
  const STEPS = steps(offer);
  return (
    <SiteShell>
      <PricingSection
        className="pt-16 pb-6"
        heading="Simple access, no surprises"
        description={DESCRIPTION[offer]}
        plans={plans(offer)}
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
