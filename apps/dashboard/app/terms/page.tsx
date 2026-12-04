import type { Metadata } from "next";
import { SiteShell } from "@/components/site/SiteShell";
import { PageHeader } from "@/components/site/PageBits";
import { BRAND, CONTACT_EMAIL, LEGAL_NAME, REFUND_DAYS } from "@/lib/nav";

export const metadata: Metadata = { title: "Terms of Service" };

const SECTIONS = [
  {
    h: "Who we are",
    p: `${BRAND} (higgstee.com) is operated by ${LEGAL_NAME}, a sole proprietor. In these terms "we" and "us" mean ${LEGAL_NAME}. Contact: ${CONTACT_EMAIL}.`,
  },
  {
    h: "Acceptance",
    p: "By requesting access to and using Higgstee, you agree to these terms. If you don't agree, don't use the service.",
  },
  {
    h: "The service",
    p: "Higgstee helps you prepare product listings and upload them to supported platforms via a browser extension. Access requires an approved account and an active free trial or paid plan.",
  },
  {
    h: "Acceptable use",
    p: "You are responsible for your content and for following each platform's own rules and terms. Don't use Higgstee to upload infringing, unlawful, or abusive content.",
  },
  {
    h: "Platform automation",
    p: "Higgstee automates actions in your browser on third-party platforms. Those platforms are independent and may change their sites or policies at any time, which can affect uploads. We provide the service on a best-effort basis.",
  },
  {
    h: "Plans & payment",
    p: `${BRAND} is sold as a subscription: 1 month (US$9.99), 3 months (US$24.99) or 1 year (US$99.99). New customers get a 7-day free trial, one per customer, which starts when you enter your payment details at checkout. Your plan is charged when the trial ends (or at checkout, if you are not eligible for a trial) and then renews automatically at the end of each period until you cancel. Prices are in US dollars; sales tax or VAT is added where it applies.`,
  },
  {
    h: "Payment processing",
    p: "Our order process is conducted by our online reseller Paddle.com. Paddle.com is the Merchant of Record for all our orders. Paddle provides all customer service inquiries and handles returns.",
  },
  {
    h: "Cancellation",
    p: "You can cancel at any time. Your plan then stops renewing, and you keep access until the end of the period you already paid for.",
  },
  {
    h: "Refunds",
    p: `You can get a full refund of any payment within ${REFUND_DAYS} days of being charged. See our Refund Policy at higgstee.com/refund for how to ask.`,
  },
  {
    h: "Accounts & termination",
    p: "We may suspend or terminate accounts that violate these terms or a platform's terms. You can stop using the service at any time.",
  },
  {
    h: "Changes",
    p: "We may update these terms or our prices. We will tell you by email before a price change applies to your plan, and you can cancel before it does.",
  },
  {
    h: "Disclaimer",
    p: `The service is provided “as is” without warranties. To the extent permitted by law, ${LEGAL_NAME} is not liable for indirect or consequential damages.`,
  },
];

export default function TermsPage() {
  return (
    <SiteShell>
      <PageHeader title="Terms of Service" subtitle="Last updated: December 3, 2026" />
      <section className="mx-auto max-w-3xl px-5 py-8 space-y-10">
        {SECTIONS.map((s) => (
          <div key={s.h}>
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">{s.h}</h2>
            <p className="mt-2 text-sm leading-relaxed text-zinc-500 dark:text-zinc-400">{s.p}</p>
          </div>
        ))}
      </section>
    </SiteShell>
  );
}
