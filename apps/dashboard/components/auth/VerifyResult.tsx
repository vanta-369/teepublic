"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CircleAlert, CircleCheck, Clock, LogIn, MonitorSmartphone, type LucideIcon } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { emailConfirmRedirect } from "@/lib/authRedirect";
import { verifyErrorFromCode, type VerifyError } from "@/lib/verifyEmail";

export type VerifyState =
  | { kind: "success" }
  | { kind: "already" }
  | { kind: "error"; error: VerifyError }
  | { kind: "signin" };

const REDIRECT_SECONDS = 3;

const ERROR_COPY: Record<VerifyError, { icon: LucideIcon; title: string; body: string }> = {
  expired: {
    icon: Clock,
    title: "This link has expired or was already used",
    body: "Verification links work once and only for a limited time. If you already verified, just sign in. Otherwise, send yourself a new link.",
  },
  invalid: {
    icon: CircleAlert,
    title: "This verification link isn't valid",
    body: "It may be incomplete or mistyped. Open the link straight from the email, or send yourself a new one.",
  },
  other_browser: {
    icon: MonitorSmartphone,
    title: "Open the link in the browser you signed up with",
    body: "This link has to be opened in the same browser you used to create your account. Sign in there, or send a new link and open it in this browser.",
  },
};

/** Supabase's implicit flow reports link errors in the #fragment, which the server never sees. */
function errorFromHash(): VerifyError | null {
  if (typeof window === "undefined" || !window.location.hash) return null;
  const h = new URLSearchParams(window.location.hash.slice(1));
  const code = h.get("error_code") ?? h.get("error");
  return code ? verifyErrorFromCode(code) : null;
}

export function VerifyResult({
  state: initial,
  email,
  awaitingApproval,
}: {
  state: VerifyState;
  email: string;
  awaitingApproval: boolean;
}) {
  const [state, setState] = useState<VerifyState>(initial);
  const [seconds, setSeconds] = useState(REDIRECT_SECONDS);

  // A fragment error outranks the "no session" fallback. Never turns an error into success.
  useEffect(() => {
    if (initial.kind !== "signin") return;
    const e = errorFromHash();
    if (e) setState({ kind: "error", error: e });
  }, [initial.kind]);

  // Verified -> dashboard; no session -> sign in. Errors wait for the user.
  const target = state.kind === "success" || state.kind === "already" ? "/dashboard" : state.kind === "signin" ? "/signin" : null;
  useEffect(() => {
    if (!target) return;
    setSeconds(REDIRECT_SECONDS);
    const tick = setInterval(() => setSeconds((s) => Math.max(0, s - 1)), 1000);
    // Full navigation, so the middleware re-reads the fresh session cookie.
    const go = setTimeout(() => window.location.assign(target), REDIRECT_SECONDS * 1000);
    return () => {
      clearInterval(tick);
      clearTimeout(go);
    };
  }, [target]);

  if (state.kind === "success" || state.kind === "already") {
    const success = state.kind === "success";
    return (
      <Card>
        <Badge icon={CircleCheck} tone="ok" />
        <h1 className="mt-5 text-2xl sm:text-3xl font-bold tracking-tight text-zinc-900 dark:text-zinc-100">
          {success ? "Email verified successfully!" : "Your email is already verified"}
        </h1>
        <p className="mt-2 text-[15px] text-zinc-500 dark:text-zinc-400">Your Higgstee account is now active.</p>
        {awaitingApproval && (
          <p className="mt-4 rounded-lg bg-ink-800 px-4 py-3 text-sm text-zinc-600 dark:text-zinc-300">
            An admin will approve your access shortly. Then you choose a plan - new customers get a
            7-day free trial that starts when you enter payment details at checkout.
          </p>
        )}
        <a href="/dashboard" className="btn-primary mt-7 w-full py-3 text-[15px] font-semibold">
          Go to Dashboard
        </a>
        <Countdown seconds={seconds} where="your dashboard" />
      </Card>
    );
  }

  if (state.kind === "signin") {
    return (
      <Card>
        <Badge icon={LogIn} tone="mute" />
        <h1 className="mt-5 text-2xl font-bold tracking-tight text-zinc-900 dark:text-zinc-100">Sign in to continue</h1>
        <p className="mt-2 text-[15px] text-zinc-500 dark:text-zinc-400">
          You&apos;re not signed in on this browser. Sign in to check your account.
        </p>
        <a href="/signin" className="btn-primary mt-7 w-full py-3 text-[15px] font-semibold">
          Sign in
        </a>
        <Countdown seconds={seconds} where="sign in" />
      </Card>
    );
  }

  const copy = ERROR_COPY[state.error];
  return (
    <Card>
      <Badge icon={copy.icon} tone="warn" />
      <h1 className="mt-5 text-2xl font-bold tracking-tight text-zinc-900 dark:text-zinc-100">{copy.title}</h1>
      <p className="mt-2 text-[15px] leading-relaxed text-zinc-500 dark:text-zinc-400">{copy.body}</p>
      <ResendForm initialEmail={email} />
      <p className="mt-6 text-sm text-zinc-500 dark:text-zinc-400">
        Already verified?{" "}
        <Link href="/signin" className="font-medium text-accent-600 underline underline-offset-2 dark:text-accent-400">
          Sign in
        </Link>
      </p>
    </Card>
  );
}

function ResendForm({ initialEmail }: { initialEmail: string }) {
  const [email, setEmail] = useState(initialEmail);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function resend(e: React.FormEvent) {
    e.preventDefault();
    const value = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setError("Enter the email you signed up with.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { error } = await createClient().auth.resend({
        type: "signup",
        email: value,
        options: { emailRedirectTo: emailConfirmRedirect(window.location.origin) },
      });
      if (error) {
        setError(
          error.status === 429 || /rate|seconds/i.test(error.message)
            ? "Too many requests. Wait a minute, then try again."
            : "Couldn't send a new link. Try again in a moment.",
        );
        return;
      }
      setSent(true);
    } catch {
      setError("Network error. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <p role="status" className="mt-6 rounded-lg bg-success-500/10 px-4 py-3 text-sm text-success-600 dark:text-success-500">
        If {email.trim()} still needs verifying, a new link is on its way. Check your inbox and spam folder.
      </p>
    );
  }

  return (
    <form onSubmit={resend} className="mt-6 space-y-3 text-left">
      <label htmlFor="resend-email" className="label">
        Send a new verification link
      </label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          id="resend-email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
          className="input flex-1"
        />
        <button type="submit" className="btn-primary shrink-0" disabled={busy}>
          {busy ? "Sending…" : "Resend link"}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-danger-600 dark:text-danger-500">
          {error}
        </p>
      )}
    </form>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return <div className="surface w-full max-w-md p-6 sm:p-9 text-center">{children}</div>;
}

function Badge({ icon: Icon, tone }: { icon: LucideIcon; tone: "ok" | "warn" | "mute" }) {
  const cls =
    tone === "ok"
      ? "bg-accent-500 text-zinc-950"
      : tone === "warn"
        ? "bg-warn-500/15 text-warn-600 dark:text-warn-500"
        : "bg-ink-800 text-zinc-600 dark:text-zinc-300";
  return (
    <div className={`mx-auto grid h-16 w-16 place-items-center rounded-full ${cls}`} aria-hidden>
      <Icon className="h-8 w-8" strokeWidth={2} />
    </div>
  );
}

function Countdown({ seconds, where }: { seconds: number; where: string }) {
  return (
    <p className="mt-4 text-sm text-zinc-500 dark:text-zinc-400" aria-live="polite">
      Taking you to {where} in {seconds}s…
    </p>
  );
}
