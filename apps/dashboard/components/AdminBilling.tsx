"use client";

// Per-user billing panel for the admin table. Two separate worlds:
//   * Manual access (free / complimentary grants, the old app trial) - our own
//     rows, changed directly through the audited admin_* RPCs.
//   * Paddle subscriptions - real billing. Every action goes to Paddle through
//     /api/admin/billing; the row here updates when Paddle's webhook confirms.

import { useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";

interface SubRow {
  id: string;
  provider: string;
  provider_subscription_id: string | null;
  plan: string;
  status: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  trial_end: string | null;
  trial_blocked: boolean;
  metadata: { kind?: string; note?: string } | null;
  created_at: string;
}

interface LiveSub {
  error?: string;
  status?: string;
  next_billed_at?: string | null;
  scheduled_change?: { action: string; effective_at: string } | null;
  transactions?: { id: string; status: string; origin: string; billed_at: string | null; created_at: string; currency: string; total: string | null }[];
}

function fmt(d: string | null | undefined): string {
  return d ? new Date(d).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
}

/** Paddle totals are in the currency's smallest unit ("999" = 9.99). */
function money(total: string | null, currency: string): string {
  if (!total) return "—";
  const n = Number(total) / 100;
  return Number.isFinite(n) ? `${n.toFixed(2)} ${currency}` : `${total} ${currency}`;
}

/** Ask for a date; returns end-of-day local time, or null if cancelled/invalid. */
function askDate(message: string, fallback: Date): Date | null {
  const raw = window.prompt(`${message} (YYYY-MM-DD)`, fallback.toISOString().slice(0, 10));
  if (raw == null) return null;
  const d = new Date(`${raw.trim()}T23:59:59`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function AdminBilling({
  userId,
  email,
  legacyTrialEnd,
  onChanged,
  refreshKey = 0,
}: {
  userId: string;
  email: string | null;
  /** Set only while the user is on the old app trial (plan = 'trial'). */
  legacyTrialEnd: string | null;
  onChanged: () => void;
  /** Changes whenever the admin table reloads: refetch so this panel never goes stale. */
  refreshKey?: number;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [subs, setSubs] = useState<SubRow[]>([]);
  const [live, setLive] = useState<Record<string, LiveSub>>({});
  const [paddleOn, setPaddleOn] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const who = email ?? "this user";

  const load = useCallback(async () => {
    setLoading(true);
    const res = await fetch(`/api/admin/billing?user=${userId}`, { cache: "no-store" });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.ok) setMsg({ ok: false, text: d.error || "Could not load billing." });
    else {
      setSubs(d.subscriptions ?? []);
      setLive(d.live ?? {});
      setPaddleOn(!!d.paddleConfigured);
    }
    setLoading(false);
  }, [userId]);

  useEffect(() => { load(); }, [load, refreshKey]);

  async function act(fn: () => Promise<string | null>, confirmMsg?: string, okText = "Done.") {
    if (confirmMsg && !window.confirm(confirmMsg)) return;
    setBusy(true);
    setMsg(null);
    try {
      const err = await fn();
      setMsg(err ? { ok: false, text: err } : { ok: true, text: okText });
      if (!err) { await load(); onChanged(); }
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message || "Action failed." });
    } finally {
      setBusy(false);
    }
  }

  const rpc = (name: string, args: Record<string, unknown>) => async () => {
    const { error } = await supabase.rpc(name, args);
    return error ? error.message || "Action failed." : null;
  };

  const paddle = (subscription: string, action: string, extra: Record<string, unknown> = {}) => async () => {
    const res = await fetch("/api/admin/billing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user: userId, subscription, action, ...extra }),
    });
    const d = await res.json().catch(() => ({}));
    return !res.ok || !d.ok ? d.error || "Paddle rejected the change." : null;
  };
  const SENT = "Sent to Paddle. The status here updates when Paddle confirms (usually seconds) - press Reload.";

  const manualRows = subs.filter((s) => s.provider === "manual");
  const paddleRows = subs.filter((s) => s.provider === "paddle");

  if (loading) return <div className="text-xs text-zinc-500">Loading billing…</div>;

  return (
    <div className="space-y-4 text-xs">
      {msg && <div className={msg.ok ? "chip-ok" : "chip-err"}>{msg.text}</div>}

      {/* ── Manual access ─────────────────────────────────────────────── */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="label">Manual access</p>
          <span className="text-zinc-500">Ours only - never changes Paddle billing.</span>
        </div>
        {manualRows.length === 0 && <p className="text-zinc-500">No manual grants.</p>}
        {manualRows.map((s) => {
          const current = s.status === "active" && (!s.current_period_end || new Date(s.current_period_end) > new Date());
          return (
            <div key={s.id} className="flex flex-wrap items-center gap-2">
              <span className={current ? "chip-ok" : "chip-mute"}>{current ? "active" : "ended"}</span>
              <span className="text-zinc-400">
                {s.metadata?.kind === "complimentary" ? `Complimentary ${s.plan.replace("pro_", "")}` : s.metadata?.kind === "free_access" ? "Free access" : `Manual ${s.plan}`}
                {" · until "}{fmt(s.current_period_end)}
                {s.metadata?.note ? ` · ${s.metadata.note}` : ""}
              </span>
              {current && (
                <>
                  <button className="btn-ghost" disabled={busy} onClick={() => {
                    const d = askDate(`New end date for this grant (${who})`, new Date(s.current_period_end ?? Date.now()));
                    if (d) void act(rpc("admin_set_manual_access_end", { p_subscription: s.id, p_until: d.toISOString() }));
                  }}>Change end</button>
                  <button className="btn-ghost" disabled={busy} onClick={() =>
                    act(rpc("admin_set_manual_access_end", { p_subscription: s.id, p_until: new Date().toISOString() }),
                      `End this manual grant for ${who} now? (Paddle billing is not affected.)`)
                  }>End now</button>
                </>
              )}
            </div>
          );
        })}
        {legacyTrialEnd && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="chip-mute">app trial</span>
            <span className="text-zinc-400">Old app trial · ends {fmt(legacyTrialEnd)}</span>
            <button className="btn-ghost" disabled={busy} onClick={() => {
              const d = askDate(`New app-trial end for ${who}`, new Date(legacyTrialEnd));
              if (d) void act(rpc("admin_set_legacy_trial_end", { target: userId, p_until: d.toISOString() }));
            }}>Change trial end</button>
          </div>
        )}
      </section>

      {/* ── Paddle ────────────────────────────────────────────────────── */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="label">Paddle subscriptions</p>
          {!paddleOn && <span className="chip-warn">PADDLE_API_KEY not set - read-only</span>}
          <button className="btn-ghost ml-auto" disabled={busy} onClick={load}>Reload</button>
        </div>
        {paddleRows.length === 0 && <p className="text-zinc-500">No Paddle subscription.</p>}
        {paddleRows.map((s) => {
          const id = s.provider_subscription_id ?? "";
          const l = live[id];
          const status = l?.status ?? s.status;
          const scheduled = l?.scheduled_change ?? null;
          const can = paddleOn && !!id && status !== "canceled";
          return (
            <div key={s.id} className="surface-soft p-3 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className={status === "active" || status === "trialing" ? "chip-ok" : status === "canceled" ? "chip-mute" : "chip-warn"}>{status}</span>
                {s.trial_blocked && <span className="chip-err">repeat trial - no access</span>}
                <span className="font-mono text-zinc-400">{id}</span>
                <span className="text-zinc-400">{s.plan.replace("pro_", "")}</span>
              </div>
              <div className="text-zinc-400">
                {status === "trialing" && <>Trial ends / first charge: {fmt(l?.next_billed_at ?? s.trial_end)} · </>}
                {status === "active" && <>Next charge: {fmt(l?.next_billed_at ?? s.current_period_end)} · </>}
                Period end: {fmt(s.current_period_end)}
                {scheduled && <> · <span className="text-warn-600 dark:text-warn-500">Scheduled {scheduled.action} on {fmt(scheduled.effective_at)}</span></>}
                {l?.error && <> · <span className="text-danger-500">{l.error}</span></>}
              </div>

              {can && (
                <div className="flex flex-wrap gap-1.5">
                  {(status === "active" || status === "trialing" || status === "past_due") && !scheduled && (
                    <button className="btn-ghost" disabled={busy} onClick={() =>
                      act(paddle(id, "cancel_at_period_end"),
                        `Cancel ${who}'s subscription at the end of the current period? No further charges; access continues until then.`, SENT)
                    }>Cancel at period end</button>
                  )}
                  {(status === "active" || status === "trialing" || status === "past_due" || status === "paused") && (
                    <button className="btn-ghost text-danger-500" disabled={busy} onClick={() =>
                      act(paddle(id, "cancel_now"),
                        `Cancel ${who}'s subscription IMMEDIATELY? Access ends now. Paddle does not refund automatically - refund from the Paddle dashboard if needed.`, SENT)
                    }>Cancel now</button>
                  )}
                  {status === "active" && !scheduled && (
                    <button className="btn-ghost" disabled={busy} onClick={() =>
                      act(paddle(id, "pause"),
                        `Pause ${who}'s subscription at the end of the current period? No charges while paused; access ends when the pause starts.`, SENT)
                    }>Pause</button>
                  )}
                  {status === "paused" && (
                    <button className="btn-ghost" disabled={busy} onClick={() =>
                      act(paddle(id, "resume"),
                        `Resume ${who}'s subscription now? This starts a new billing period and CHARGES them immediately.`, SENT)
                    }>Resume (charges now)</button>
                  )}
                  {scheduled && (
                    <button className="btn-ghost" disabled={busy} onClick={() =>
                      act(paddle(id, "undo_scheduled_change"),
                        `Remove the scheduled ${scheduled.action}? The subscription will continue and renew as normal.`, SENT)
                    }>Undo scheduled {scheduled.action}</button>
                  )}
                  {status === "trialing" && (
                    <button className="btn-ghost" disabled={busy} onClick={() => {
                      const d = askDate(`New trial end (= first charge date) for ${who}`, new Date(l?.next_billed_at ?? s.trial_end ?? Date.now()));
                      if (d) void act(paddle(id, "set_trial_end", { until: d.toISOString() }),
                        `Move ${who}'s trial end and first charge to ${d.toLocaleString()}?`, SENT);
                    }}>Change trial end</button>
                  )}
                </div>
              )}

              {l?.transactions && l.transactions.length > 0 && (
                <table className="w-full">
                  <thead>
                    <tr className="text-left text-zinc-500">
                      <th className="py-1 pr-3 font-normal">Date</th>
                      <th className="py-1 pr-3 font-normal">Payment</th>
                      <th className="py-1 pr-3 font-normal">Type</th>
                      <th className="py-1 font-normal text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {l.transactions.map((t) => (
                      <tr key={t.id} className="text-zinc-400">
                        <td className="py-1 pr-3 font-mono">{fmt(t.billed_at ?? t.created_at)}</td>
                        <td className="py-1 pr-3">
                          <span className={t.status === "completed" || t.status === "paid" ? "chip-ok" : t.status === "past_due" || t.status === "canceled" ? "chip-err" : "chip-mute"}>{t.status}</span>
                        </td>
                        <td className="py-1 pr-3">{t.origin.replace(/_/g, " ")}</td>
                        <td className="py-1 text-right font-mono">{money(t.total, t.currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          );
        })}
      </section>
    </div>
  );
}

// ── Production setup check (admin) ──────────────────────────────────────────
// Shows which server variables THIS deployment actually sees (presence only)
// and validates the price ids against Paddle. Nothing secret is returned.

interface ConfigCheck {
  ok: boolean;
  environment: string;
  vars: Record<string, boolean | string>;
  apiKeyEnvironment: string | null;
  clientTokenEnvironment: string | null;
  prices: { key: string; set: boolean; ok?: boolean; error?: string; problems?: string[] }[];
  problems: string[];
}

export function PaddleSetupCheck() {
  const [data, setData] = useState<ConfigCheck | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch("/api/admin/billing?check=config", { cache: "no-store" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.ok) setErr(d.error || `HTTP ${res.status}`);
      else setData(d.config as ConfigCheck);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { void run(); }, [run]);

  return (
    <div className="surface p-4 space-y-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <p className="label">Paddle setup ({data?.environment ?? "…"})</p>
        {data && <span className={data.ok ? "chip-ok" : "chip-err"}>{data.ok ? "ready" : `${data.problems.length} problem(s)`}</span>}
        <button className="btn-ghost ml-auto" disabled={busy} onClick={run}>{busy ? "Checking…" : "Re-check"}</button>
      </div>
      {err && <div className="chip-err">{err}</div>}
      {data && (
        <>
          {data.problems.length > 0 && (
            <ul className="space-y-1 text-danger-500">
              {data.problems.map((p) => <li key={p}>• {p}</li>)}
            </ul>
          )}
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(data.vars).map(([k, v]) => (
              <span key={k} className={v === false ? "chip-err" : "chip-ok"}>
                {k}{typeof v === "string" ? `: ${v}` : v ? " ✓" : " missing"}
              </span>
            ))}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {data.prices.map((p) => (
              <span key={p.key} className={!p.set ? "chip-mute" : p.ok ? "chip-ok" : "chip-err"}>
                {p.key}{!p.set ? " not set" : p.ok ? " ✓" : " ✗"}
              </span>
            ))}
          </div>
          <p className="text-zinc-500">
            Not checkable here: transaction write permission on the API key (needed to open checkout),
            Paddle domain approval, and the default payment link - the first real checkout confirms those.
          </p>
        </>
      )}
    </div>
  );
}
