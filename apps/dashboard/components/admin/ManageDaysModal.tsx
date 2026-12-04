"use client";

// "Manage days" - one user's remaining access, adjusted from the admin table.
//
// Three separate sources, never mixed:
//   * Manual access  - our own grant (provider = 'manual'). ACCESS ONLY:
//                      admin_adjust_manual_access() touches manual rows only,
//                      never Paddle, never billing. Access = any current
//                      source, so shortening it never shortens a Paddle
//                      trial or a paid period.
//   * Paddle trial   - BILLING: moving the trial end moves the first charge.
//                      Goes through Paddle's API (set_trial_end), or ends the
//                      trial by cancelling the subscription (cancel_now - no
//                      charge). Paddle confirms by webhook.
//   * App trial      - the old pre-Paddle trial (plan = 'trial').
// Paid Paddle subscriptions are never re-dated here: billing dates and charges
// only change from the Billing panel's explicit actions.
//
// Every change is previewed (current vs resulting dates) and confirmed in this
// modal, and recorded in the audit log by the server.

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { DAY_OPS, latest, newEndDate, remainingDays, type DayOp } from "@/lib/adminDays";

export interface ManageDaysUser {
  id: string;
  email: string | null;
  effective_status: string;
  plan: string;
  /** Legacy app-trial end; meaningful only while plan = 'trial'. */
  trial_end: string | null;
  manual_until?: string | null;
  manual_kind?: string | null;
}

export interface ManageDaysPaddle {
  subscription_id: string;
  status: string;
  trial_ends_at: string | null;
  next_billed_at: string | null;
  period_ends_at: string | null;
  scheduled_change: string | null;
  source: "paddle" | "database";
}

type Target = "manual" | "paddle_trial" | "app_trial";

const TARGET_INFO: Record<Target, { label: string; kind: "access" | "billing"; note: string }> = {
  manual: {
    label: "Manual access",
    kind: "access",
    note: "Changes access only. Paddle billing, trial and payment dates are not touched.",
  },
  paddle_trial: {
    label: "Paddle trial",
    kind: "billing",
    note: "Billing change: the trial end IS the first charge date. Sent to Paddle's API.",
  },
  app_trial: {
    label: "App trial",
    kind: "access",
    note: "The old in-app trial. Changes access only; no billing involved.",
  },
};

const d = (v: string | null | undefined) => (v ? new Date(v) : null);

function fmt(v: Date | null): string {
  return v ? v.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
}
function days(n: number | null): string {
  return n === null ? "—" : `${n} day${n === 1 ? "" : "s"}`;
}

export function ManageDaysModal({
  user,
  paddle,
  onClose,
  onDone,
}: {
  user: ManageDaysUser;
  paddle: ManageDaysPaddle | undefined;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);

  // ── Current state of each source ──────────────────────────────────────────
  const paddleTrialing = paddle?.status === "trialing" && !!paddle.subscription_id;
  const paddlePaid = paddle && ["active", "past_due"].includes(paddle.status);
  const paddleTrialEnd = paddleTrialing ? d(paddle!.trial_ends_at ?? paddle!.next_billed_at) : null;
  const manualEnd = d(user.manual_until);
  const manualCurrent = manualEnd && manualEnd > now ? manualEnd : null;
  const appTrialEnd = user.plan === "trial" ? d(user.trial_end) : null;
  const paidUntil = paddlePaid ? d(paddle!.period_ends_at) : null;
  const nextPayment = d(paddle?.next_billed_at ?? null);

  const targets: Target[] = [
    ...(paddleTrialing ? (["paddle_trial"] as Target[]) : []),
    ...(appTrialEnd ? (["app_trial"] as Target[]) : []),
    "manual",
  ];
  const [target, setTarget] = useState<Target>(targets[0]);
  const [op, setOp] = useState<DayOp>("add");
  const [daysInput, setDaysInput] = useState("7");
  const [dateInput, setDateInput] = useState("");
  const [reason, setReason] = useState("");
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setAck(false), [target, op, daysInput, dateInput]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const currentEnd = target === "paddle_trial" ? paddleTrialEnd : target === "app_trial" ? appTrialEnd : manualCurrent;
  const n = op === "add" || op === "subtract" || op === "set_remaining" ? Number(daysInput) : null;
  const result = newEndDate(op, currentEnd, n, op === "set_date" ? dateInput : null, now);
  const ends = !!result && result <= now;

  // Overall access before/after: any current source grants.
  const others = {
    manual: target === "manual" ? null : manualCurrent,
    paddle_trial: target === "paddle_trial" ? null : paddleTrialEnd,
    app_trial: target === "app_trial" ? null : appTrialEnd && appTrialEnd > now ? appTrialEnd : null,
  };
  const accessNow = latest(manualCurrent, paddleTrialEnd, appTrialEnd && appTrialEnd > now ? appTrialEnd : null, paidUntil);
  const accessAfter = latest(others.manual, others.paddle_trial, others.app_trial, paidUntil, ends ? null : result);
  const nextPaymentAfter =
    target === "paddle_trial" ? (ends ? null : result) : nextPayment;

  // ── Validation ────────────────────────────────────────────────────────────
  let problem: string | null = null;
  if (!result) problem = op === "set_date" ? "Pick a date." : op === "subtract" && !currentEnd ? "There is nothing to subtract from." : "Enter a number of days (1-3650).";
  else if (target === "paddle_trial" && op !== "end_now" && result.getTime() < now.getTime() + 60 * 60_000)
    problem = "A Paddle trial must end at least 1 hour from now. To end it now, choose \"End access now\" (cancels the subscription, no charge).";
  else if (target === "manual" && ends && !manualCurrent) problem = "This user has no current manual access to end.";

  const billing = TARGET_INFO[target].kind === "billing";
  const cancelsPaddle = target === "paddle_trial" && op === "end_now";
  const canSubmit = !problem && !busy && (!billing || ack);

  async function submit() {
    if (!result || !canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      let err: string | null = null;
      const reasonText = reason.trim() || null;
      if (target === "manual") {
        const { error: e } = await supabase.rpc("admin_adjust_manual_access", {
          target: user.id,
          p_until: (ends ? now : result).toISOString(),
          p_op: op,
          p_days: n,
          p_reason: reasonText,
        });
        err = e ? e.message || "Change failed." : null;
      } else if (target === "app_trial") {
        const { error: e } = await supabase.rpc("admin_set_legacy_trial_end", {
          target: user.id,
          p_until: (ends ? now : result).toISOString(),
        });
        err = e ? e.message || "Change failed." : null;
      } else {
        const res = await fetch("/api/admin/billing", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            user: user.id,
            subscription: paddle!.subscription_id,
            action: cancelsPaddle ? "cancel_now" : "set_trial_end",
            ...(cancelsPaddle ? {} : { until: result.toISOString() }),
            audit: { op, days: n ?? undefined, from: paddleTrialEnd?.toISOString(), reason: reasonText ?? undefined },
          }),
        });
        const j = await res.json().catch(() => ({}));
        err = !res.ok || !j.ok ? j.error || "Paddle rejected the change." : null;
      }
      if (err) {
        setError(err);
        return;
      }
      onDone(
        target === "paddle_trial"
          ? "Sent to Paddle. Dates update here as soon as Paddle confirms."
          : "Access updated.",
      );
    } catch (e) {
      setError((e as Error).message || "Network error.");
    } finally {
      setBusy(false);
    }
  }

  const Row = ({ k, a, b, hi }: { k: string; a: string; b?: string; hi?: boolean }) => (
    <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3 py-1.5">
      <span className="text-zinc-500">{k}</span>
      <span className="text-zinc-700 dark:text-zinc-300 font-mono text-xs sm:text-sm">{a}</span>
      {b !== undefined && (
        <span className={`font-mono text-xs sm:text-sm ${hi ? "text-accent-600 dark:text-accent-400 font-semibold" : "text-zinc-700 dark:text-zinc-300"}`}>{b}</span>
      )}
    </div>
  );

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/60 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="manage-days-title"
      onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}
    >
      <div className="surface w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6 space-y-5 text-sm">
        <div className="flex items-start gap-3">
          <div className="min-w-0">
            <h2 id="manage-days-title" className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">Manage days</h2>
            <p className="font-mono text-xs text-zinc-500 break-all">{user.email ?? user.id}</p>
          </div>
          <button type="button" className="btn-ghost ml-auto !px-2.5" onClick={onClose} disabled={busy} aria-label="Close">✕</button>
        </div>

        {/* Current sources, kept apart */}
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="surface-soft p-3">
            <p className="label">Paddle</p>
            <p className="mt-1 text-zinc-700 dark:text-zinc-200">{paddle ? paddle.status : "No subscription"}</p>
            {paddleTrialing && <p className="text-xs text-zinc-500">Trial ends {fmt(paddleTrialEnd)} · {days(remainingDays(paddleTrialEnd, now))} left</p>}
            {paddlePaid && <p className="text-xs text-zinc-500">Paid until {fmt(paidUntil)}</p>}
            {nextPayment && <p className="text-xs text-zinc-500">Next payment {fmt(nextPayment)}</p>}
            {paddle?.scheduled_change && <p className="text-xs text-warn-600 dark:text-warn-500">Scheduled {paddle.scheduled_change}</p>}
          </div>
          <div className="surface-soft p-3">
            <p className="label">Manual access</p>
            <p className="mt-1 text-zinc-700 dark:text-zinc-200">
              {manualCurrent ? (user.manual_kind === "complimentary" ? "Complimentary" : "Free access") : "None"}
            </p>
            {manualCurrent && <p className="text-xs text-zinc-500">Until {fmt(manualCurrent)} · {days(remainingDays(manualCurrent, now))} left</p>}
          </div>
          <div className="surface-soft p-3">
            <p className="label">Overall access</p>
            <p className="mt-1 text-zinc-700 dark:text-zinc-200">{user.effective_status.replace(/_/g, " ")}</p>
            <p className="text-xs text-zinc-500">
              {accessNow ? <>Until {fmt(accessNow)} · {days(remainingDays(accessNow, now))} left</> : "No current access"}
              {paddlePaid && !paddle?.scheduled_change ? " (renews)" : ""}
            </p>
          </div>
        </div>

        {/* What to change */}
        <div className="space-y-2">
          <p className="label">Adjust</p>
          <div className="flex flex-wrap gap-1.5">
            {targets.map((t) => (
              <button key={t} type="button" className={t === target ? "tab tab-active" : "tab"} onClick={() => setTarget(t)} disabled={busy}>
                {TARGET_INFO[t].label}
                <span className={TARGET_INFO[t].kind === "billing" ? "chip-warn" : "chip-mute"}>{TARGET_INFO[t].kind}</span>
              </button>
            ))}
          </div>
          <p className="text-xs text-zinc-500">{TARGET_INFO[target].note}</p>
          {paddlePaid && target === "manual" && (
            <p className="text-xs text-zinc-500">
              Paid subscription: billing dates are never changed here. Manual days only add access beyond the paid period;
              they can&apos;t shorten it. To stop billing, use the Billing panel.
            </p>
          )}
        </div>

        <div className="flex flex-wrap gap-1.5">
          {DAY_OPS.map((o) => (
            <button key={o.op} type="button" className={o.op === op ? "tab tab-active" : "tab"} onClick={() => setOp(o.op)} disabled={busy}>
              {o.label}
            </button>
          ))}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          {(op === "add" || op === "subtract" || op === "set_remaining") && (
            <label className="space-y-1">
              <span className="label">Days</span>
              <input className="input font-mono" type="number" min={1} max={3650} step={1} value={daysInput} onChange={(e) => setDaysInput(e.target.value)} disabled={busy} />
            </label>
          )}
          {op === "set_date" && (
            <label className="space-y-1">
              <span className="label">Expires (end of day)</span>
              <input className="input font-mono" type="date" value={dateInput} onChange={(e) => setDateInput(e.target.value)} disabled={busy} />
            </label>
          )}
          <label className={`space-y-1 ${op === "end_now" ? "sm:col-span-2" : ""}`}>
            <span className="label">Reason (audit log, optional)</span>
            <input className="input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. support goodwill" disabled={busy} />
          </label>
        </div>

        {/* Preview */}
        <div className="surface-soft p-4">
          <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3 pb-1 text-xs uppercase tracking-wider text-zinc-500">
            <span />
            <span>Now</span>
            <span>After</span>
          </div>
          <Row k={`${TARGET_INFO[target].label} ends`} a={fmt(currentEnd)} b={result ? (ends ? "ends now" : fmt(result)) : "—"} hi />
          <Row k="Remaining days" a={days(remainingDays(currentEnd, now))} b={result ? days(remainingDays(ends ? null : result, now) ?? 0) : "—"} hi />
          <Row k="Overall access until" a={fmt(accessNow)} b={result ? fmt(accessAfter) : "—"} />
          <Row k="Next payment" a={fmt(nextPayment)} b={result ? (cancelsPaddle ? "none (cancelled)" : fmt(nextPaymentAfter)) : "—"} hi={target === "paddle_trial"} />
        </div>

        {problem && <p className="text-xs text-warn-600 dark:text-warn-500">{problem}</p>}
        {error && <div className="chip-err">{error}</div>}

        {billing && !problem && result && (
          <label className="flex items-start gap-2 rounded-lg border border-warn-500/40 bg-warn-500/10 p-3 text-xs text-zinc-700 dark:text-zinc-200">
            <input type="checkbox" className="mt-0.5" checked={ack} onChange={(e) => setAck(e.target.checked)} disabled={busy} />
            <span>
              {cancelsPaddle ? (
                <>I understand this <b>cancels the Paddle subscription immediately</b>. The trial ends now, there is no charge and no future billing.</>
              ) : (
                <>I understand this changes the <b>first charge date in Paddle to {fmt(result)}</b>. Paddle will charge the plan price then unless the subscription is cancelled first.</>
              )}
            </span>
          </label>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className={cancelsPaddle || ends ? "btn-danger" : "btn-primary"} onClick={submit} disabled={!canSubmit}>
            {busy
              ? "Saving…"
              : cancelsPaddle
                ? "Cancel Paddle subscription"
                : target === "paddle_trial"
                  ? "Change billing date in Paddle"
                  : ends
                    ? "End access"
                    : "Apply access change"}
          </button>
        </div>
      </div>
    </div>
  );
}
