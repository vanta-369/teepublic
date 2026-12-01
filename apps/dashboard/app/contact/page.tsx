import type { Metadata } from "next";
import { Mail } from "lucide-react";
import { SiteShell } from "@/components/site/SiteShell";
import { PageHeader } from "@/components/site/PageBits";
import { ContactForm } from "@/components/site/ContactForm";
import { SocialConnect } from "@/components/ui/connect-with-us";

export const metadata: Metadata = { title: "Contact" };

const CONTACT_EMAIL = "imaaaddev@gmail.com";

export default function ContactPage() {
  return (
    <SiteShell>
      <PageHeader
        eyebrow="Contact"
        title="Get in touch"
        subtitle="Questions about access, billing, or the extension? We're happy to help."
      />
      <section className="mx-auto max-w-2xl px-5 py-8">
        <div className="surface p-5 mb-5 flex items-center gap-3">
          <Mail className="h-5 w-5 shrink-0 text-accent-500" aria-hidden />
          <div className="min-w-0">
            <p className="text-sm text-zinc-500 dark:text-zinc-400">Email</p>
            <a href={`mailto:${CONTACT_EMAIL}`} className="font-medium break-all text-accent-500 hover:text-accent-400">
              {CONTACT_EMAIL}
            </a>
          </div>
        </div>
        <ContactForm />
      </section>
      <SocialConnect />
    </SiteShell>
  );
}
