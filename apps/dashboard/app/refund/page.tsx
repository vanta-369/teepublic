import type { Metadata } from "next";
import Link from "next/link";
import { SiteShell } from "@/components/site/SiteShell";
import { PageHeader } from "@/components/site/PageBits";
import { BRAND, CONTACT_EMAIL, LEGAL_NAME, REFUND_DAYS } from "@/lib/nav";

export const metadata: Metadata = { title: "Refund Policy" };

const SECTIONS: { h: string; p: React.ReactNode }[] = [
  {
    h: `${REFUND_DAYS}-day money-back guarantee`,
    p: `If ${BRAND} isn't right for you, you can ask for a full refund of any payment within ${REFUND_DAYS} days of the date you were charged. This applies to the 1-month, 3-month and 1-year plans, and to renewals. No questions asked.`,
  },
  {
    h: "Free trial",
    p: "New customers get a 7-day free trial, one per customer. It starts when you enter your payment details at checkout. You are not charged during the trial, and if you cancel before it ends you will not be charged at all.",
  },
  {
    h: "How to ask for a refund",
    p: (
      <>
        Email us at{" "}
        <a href={`mailto:${CONTACT_EMAIL}`} className="text-accent-600 underline dark:text-accent-400">
          {CONTACT_EMAIL}
        </a>{" "}
        from the email address on your account, or reply to the receipt you got from Paddle. Tell us the
        email you signed up with and the date of the payment. You can also{" "}
        <Link href="/contact" className="text-accent-600 underline dark:text-accent-400">
          contact us here
        </Link>
        .
      </>
    ),
  },
  {
    h: "How refunds are paid",
    p: "Refunds go back to the payment method you used. Our payments are handled by Paddle.com, our reseller and Merchant of Record, who issues the refund. It usually appears within 5–10 business days, depending on your bank.",
  },
  {
    h: "Cancelling",
    p: `You can cancel at any time. Cancelling stops future renewals; you keep access until the end of the period you already paid for. Cancelling does not by itself refund a payment - ask for a refund within ${REFUND_DAYS} days if you want one.`,
  },
  {
    h: `After ${REFUND_DAYS} days`,
    p: `Payments older than ${REFUND_DAYS} days are not refundable, except where the law where you live requires it.`,
  },
  {
    h: "Who you are dealing with",
    p: `${BRAND} is operated by ${LEGAL_NAME}. Our order process is conducted by our online reseller Paddle.com. Paddle.com is the Merchant of Record for all our orders and also handles returns and refunds.`,
  },
];

export default function RefundPage() {
  return (
    <SiteShell>
      <PageHeader title="Refund Policy" subtitle="Last updated: December 3, 2026" />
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
