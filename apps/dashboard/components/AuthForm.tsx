"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

type Mode = "login" | "register";

// Single form used by both /signin (mode="login") and /signup (mode="register").
// Sign-up is a REQUEST ACCESS flow: verify email -> admin approval -> choose a
// plan at checkout. The 7-day free trial (first-time customers only) starts
// only when the customer enters payment details in Paddle checkout.
//
// ?plan= (from /pricing via /start) is carried along: sent with the signup so
// it is saved on the account, and on sign-in it lands on that plan's checkout.
//
// NOTE: we read ?next= from window (not useSearchParams) so this component is
// server-rendered and visible immediately, instead of being forced client-only
// behind a Suspense boundary that stays blank if hydration is disrupted.
const PLANS = ["pro_monthly", "pro_quarterly", "pro_yearly"];

export function AuthForm({ mode }: { mode: Mode }) {
  const isRegister = mode === "register";

  const [next, setNext] = useState("/dashboard");
  const [plan, setPlan] = useState<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const p = params.get("plan");
    const chosen = p && PLANS.includes(p) ? p : null;
    setPlan(chosen);
    const n = params.get("next");
    if (n) setNext(n);
    else if (chosen) setNext(`/dashboard/subscription?plan=${chosen}`);
  }, []);
  const planQuery = plan ? `?plan=${plan}` : "";

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (isRegister && password !== confirm) {
      setError("Passwords don't match.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/auth/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isRegister && plan ? { email, password, plan } : { email, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setError(data.error || "Something went wrong. Try again.");
        return;
      }
      if (data.needsConfirmation) {
        setNotice(`Check ${email} for a confirmation link, then sign in to finish requesting access.`);
        setPassword("");
        setConfirm("");
        return;
      }
      // Full navigation so middleware re-evaluates with the fresh cookie.
      window.location.assign(next);
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="surface p-6 w-full max-w-md">
      <div className="mb-6">
        <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
          {isRegister ? "Request access" : "Sign in"}
        </h2>
        <p className="text-sm text-zinc-400 mt-1">
          {isRegister
            ? "Create your Higgstee account. Once it's approved, you choose a plan."
            : "Access your Higgstee dashboard."}
        </p>
      </div>

      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label className="label" htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            className="input font-mono"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            spellCheck={false}
            required
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="label" htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            className="input font-mono"
            placeholder={isRegister ? "at least 8 characters" : "••••••••"}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={isRegister ? "new-password" : "current-password"}
            minLength={isRegister ? 8 : undefined}
            required
          />
        </div>

        {isRegister && (
          <div className="flex flex-col gap-1.5">
            <label className="label" htmlFor="confirm">Confirm password</label>
            <input
              id="confirm"
              type="password"
              className="input font-mono"
              placeholder="re-enter password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              minLength={8}
              required
            />
          </div>
        )}

        {!isRegister && (
          <div className="text-right -mt-1">
            <Link href="/forgot-password" className="text-xs text-accent-500 hover:text-accent-400">
              Forgot password?
            </Link>
          </div>
        )}

        {isRegister && (
          <p className="text-xs text-zinc-500">
            After signing up you&apos;ll verify your email and an admin approves your
            account. Then you choose a plan at checkout - new customers get a 7-day free
            trial that starts when they enter payment details.
          </p>
        )}

        {notice && <div className="chip-mute w-full justify-center py-2 text-center">{notice}</div>}
        {error && <div className="chip-err w-full justify-center py-2 text-center">{error}</div>}

        <button type="submit" className="btn-primary w-full" disabled={busy}>
          {busy ? "Working…" : isRegister ? "Request Access" : "Sign in"}
        </button>
      </form>

      <div className="mt-5 text-center text-xs text-zinc-400">
        {isRegister ? (
          <>
            Already have an account?{" "}
            <Link href={`/signin${planQuery}`} className="text-accent-400 hover:text-accent-300 underline underline-offset-2">
              Sign in
            </Link>
          </>
        ) : (
          <>
            No account yet?{" "}
            <Link href={`/signup${planQuery}`} className="text-accent-400 hover:text-accent-300 underline underline-offset-2">
              Request access
            </Link>
          </>
        )}
      </div>
    </div>
  );
}
