"use client";

// Admin user management, driven entirely by the audited admin_* RPCs (each is
// SECURITY DEFINER + checks is_admin() server-side and writes activity_logs).
// Reads go through admin_list_users(), which returns each user's EFFECTIVE
// status (trials resolved by the DB clock) — the same truth the app enforces.
// Hard delete still uses the service-role /api/admin/users route.

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { AdminBilling, PaddleSetupCheck } from "@/components/AdminBilling";
import { ManageDaysModal } from "@/components/admin/ManageDaysModal";

interface AdminUser {
  id: string;
  email: string | null;
  full_name: string | null;
  is_admin: boolean;
  approved: boolean;
  approved_at: string | null;
  plan: string;
  account_status: string;
  effective_status: string;
  trial_end: string | null;
  suspended_at: string | null;
  created_at: string;
  // Billing summary (0017). Paddle = real billing; manual = admin grants.
  paddle_status?: string | null;
  paddle_period_end?: string | null;
  paddle_cancel_scheduled?: boolean | null;
  paddle_trial_blocked?: boolean | null;
  manual_until?: string | null;
  manual_kind?: string | null;
}

// Live Paddle timestamps per user (GET /api/admin/billing?summary=paddle).
interface PaddleSummary {
  subscription_id: string;
  status: string;
  trial_ends_at: string | null;
  next_billed_at: string | null;
  period_ends_at: string | null;
  scheduled_change: string | null;
  source: "paddle" | "database";
}

const DAY_MS = 86_400_000;

/** "7 days left", "1 day left", "less than a day left". */
function daysLeft(end: string, now: number): string | null {
  const ms = Date.parse(end) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  if (ms < DAY_MS) return "less than a day left";
  const d = Math.ceil(ms / DAY_MS);
  return `${d} day${d === 1 ? "" : "s"} left`;
}

type Filter = "all" | "pending" | "trialing" | "active" | "expired" | "suspended";

const FILTERS: { key: Filter; label: string }[] = [
  { key: "all",       label: "All" },
  { key: "pending",   label: "Pending" },
  { key: "trialing",  label: "Trialing" },
  { key: "active",    label: "Active" },
  { key: "expired",   label: "Expired" },
  { key: "suspended", label: "Suspended" },
];

function fmtDate(d: string | null): string {
  return d ? new Date(d).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—";
}

function planLabel(plan: string): string {
  return { pro_monthly: "Pro Monthly", pro_quarterly: "Pro 3 Months", pro_yearly: "Pro Yearly", trial: "Trial", none: "—" }[plan] ?? plan;
}

function StatusChip({ status, suffix }: { status: string; suffix?: string | null }) {
  const cls: Record<string, string> = {
    active: "chip-ok",
    trialing: "chip-ok",
    pending_approval: "chip-warn",
    pending_verification: "chip-warn",
    expired: "chip-warn",
    cancelled: "chip-mute",
    suspended: "chip-err",
  };
  return (
    <span className={cls[status] ?? "chip-mute"}>
      {status.replace(/_/g, " ")}
      {suffix ? ` · ${suffix}` : ""}
    </span>
  );
}

function inFilter(status: string, f: Filter): boolean {
  if (f === "all") return true;
  if (f === "pending") return status === "pending_approval" || status === "pending_verification";
  if (f === "expired") return status === "expired" || status === "cancelled";
  return status === f;
}

export function AdminUsers() {
  const supabase = useMemo(() => createClient(), []);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [billingFor, setBillingFor] = useState<string | null>(null);
  const [showSetup, setShowSetup] = useState(false);
  const [paddle, setPaddle] = useState<Record<string, PaddleSummary>>({});
  const [paddleError, setPaddleError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [daysFor, setDaysFor] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Bumped on every reload so an open Billing panel refetches too (it used to
  // keep showing "No manual grants" after a grant made from the table).
  const [version, setVersion] = useState(0);

  // Paddle's own trial-end / next-billing timestamps, read live by the server.
  const loadPaddle = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/billing?summary=paddle", { cache: "no-store" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.ok) {
        setPaddleError(d.error || `HTTP ${res.status}`);
        return;
      }
      setPaddle(d.subscriptions ?? {});
      setPaddleError(d.paddleError ?? null);
    } catch (e) {
      setPaddleError((e as Error).message);
    }
  }, []);

  // Countdown re-renders every minute; Paddle data refreshes every 5 minutes
  // (and after every admin action - see load()).
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 60_000);
    const refresh = setInterval(() => void loadPaddle(), 300_000);
    return () => {
      clearInterval(tick);
      clearInterval(refresh);
    };
  }, [loadPaddle]);

  const load = useCallback(async () => {
    setError(null);
    void loadPaddle();
    setNow(Date.now());
    const { data, error } = await supabase.rpc("admin_list_users");
    if (error) {
      setError(error.message || "Failed to load users.");
      setLoading(false);
      return;
    }
    setUsers((data as AdminUser[]) ?? []);
    setVersion((v) => v + 1);
    setLoading(false);
  }, [supabase, loadPaddle]);

  useEffect(() => { load(); }, [load]);

  // Run an admin action: optional confirm, per-row busy, error surface, reload.
  async function run(
    id: string,
    fn: () => Promise<{ error: unknown }>,
    confirmMsg?: string,
  ): Promise<void> {
    if (confirmMsg && !window.confirm(confirmMsg)) return;
    setBusyId(id);
    setError(null);
    try {
      const { error } = await fn();
      if (error) {
        setError((error as { message?: string }).message || "Action failed.");
        return;
      }
      await load(); // reload so effective_status recomputes
    } catch (e) {
      setError((e as Error).message || "Network error.");
    } finally {
      setBusyId(null);
    }
  }

  const approve = (u: AdminUser) =>
    run(u.id, async () => {
      const { error } = await supabase.rpc("admin_approve_user", { target: u.id, trial_days: 7 });
      return { error };
    });

  // Manual access (provider = 'manual' rows, migration 0017). Never touches
  // Paddle billing. Free access extends from the current grant's end if any.
  const freeAccess = (u: AdminUser) => {
    const raw = window.prompt(`Give ${u.email ?? "user"} free access for how many days?`, "7");
    if (raw == null) return;
    const days = Number(raw);
    if (!Number.isFinite(days) || days <= 0) { setError("Enter a positive number of days."); return; }
    const from = u.manual_until && new Date(u.manual_until) > new Date() ? new Date(u.manual_until) : new Date();
    const until = new Date(from.getTime() + days * 86_400_000);
    return run(u.id, async () => {
      const { error } = await supabase.rpc("admin_grant_manual_access", {
        target: u.id, p_kind: "free_access", p_until: until.toISOString(),
      });
      return { error };
    });
  };

  const grant = (u: AdminUser, plan: "pro_monthly" | "pro_yearly", months: number) =>
    run(
      u.id,
      async () => {
        const until = new Date();
        until.setMonth(until.getMonth() + months);
        const { error } = await supabase.rpc("admin_grant_manual_access", {
          target: u.id, p_kind: "complimentary", p_until: until.toISOString(), p_plan: plan,
        });
        return { error };
      },
      `Grant a complimentary ${planLabel(plan)} (${months} month${months > 1 ? "s" : ""}, no charge) to ${u.email ?? "this user"}?`,
    );

  const suspend = (u: AdminUser) =>
    run(
      u.id,
      async () => {
        const { error } = await supabase.rpc("admin_suspend_user", { target: u.id });
        return { error };
      },
      `Suspend ${u.email ?? "this user"}? They lose all access immediately.` +
        (u.paddle_status && u.paddle_status !== "canceled"
          ? "\n\nThis does NOT stop Paddle billing - cancel or pause their subscription under Billing too."
          : ""),
    );

  const restore = (u: AdminUser) =>
    run(u.id, async () => {
      const { error } = await supabase.rpc("admin_reactivate_user", { target: u.id });
      return { error };
    });

  const revoke = (u: AdminUser) =>
    run(
      u.id,
      async () => {
        const { error } = await supabase.rpc("admin_revoke_access", { target: u.id });
        return { error };
      },
      `Remove access for ${u.email ?? "this user"}? The account is blocked and manual grants end.` +
        (u.paddle_status && u.paddle_status !== "canceled"
          ? "\n\nTheir Paddle subscription keeps billing - cancel it under Billing."
          : ""),
    );

  const remove = (u: AdminUser) =>
    run(
      u.id,
      async () => {
        const res = await fetch("/api/admin/users", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: u.id }),
        });
        const d = await res.json().catch(() => ({}));
        return { error: !res.ok || !d.ok ? { message: d.error || "Delete failed." } : null };
      },
      `Permanently DELETE ${u.email ?? "this user"}? This removes their account and cannot be undone.`,
    );

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: users.length, pending: 0, trialing: 0, active: 0, expired: 0, suspended: 0 };
    for (const u of users) {
      (["pending", "trialing", "active", "expired", "suspended"] as Filter[]).forEach((f) => {
        if (inFilter(u.effective_status, f)) c[f]++;
      });
    }
    return c;
  }, [users]);

  const shown = useMemo(() => users.filter((u) => inFilter(u.effective_status, filter)), [users, filter]);

  if (loading) {
    return <div className="surface p-6 text-sm text-zinc-400">Loading users…</div>;
  }

  return (
    <div className="space-y-4">
      {error && <div className="chip-err w-full justify-center py-2">{error}</div>}

      <div className="flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            onClick={() => setFilter(f.key)}
            className={filter === f.key ? "btn-primary" : "btn-ghost"}
          >
            {f.label} <span className="opacity-60">({counts[f.key]})</span>
          </button>
        ))}
        <button className="btn-ghost ml-auto" onClick={() => setShowSetup((s) => !s)}>
          {showSetup ? "Hide Paddle setup" : "Check Paddle setup"}
        </button>
        <button className="btn-ghost" onClick={load}>Refresh</button>
      </div>

      {showSetup && <PaddleSetupCheck />}

      {(() => {
        const u = daysFor ? users.find((x) => x.id === daysFor) : null;
        return u ? (
          <ManageDaysModal
            user={u}
            paddle={paddle[u.id]}
            onClose={() => setDaysFor(null)}
            onDone={(m) => {
              setDaysFor(null);
              setNotice(m);
              void load();
            }}
          />
        ) : null;
      })()}

      {notice && (
        <div className="chip-ok cursor-pointer" onClick={() => setNotice(null)}>{notice}</div>
      )}

      {paddleError && (
        <div className="chip-warn">Live Paddle dates unavailable ({paddleError}) - showing the last webhook-synced dates.</div>
      )}

      <div className="surface overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left border-b border-zinc-700/60">
              <th className="px-4 py-3 label">User</th>
              <th className="px-4 py-3 label">Plan</th>
              <th className="px-4 py-3 label">Status</th>
              <th className="px-4 py-3 label">Approved</th>
              <th className="px-4 py-3 label">Trial ends</th>
              <th className="px-4 py-3 label">Next billing</th>
              <th className="px-4 py-3 label text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((u) => {
              const busy = busyId === u.id;
              const suspended = u.effective_status === "suspended";
              const open = billingFor === u.id;
              const pd = paddle[u.id];
              // Paddle trial first; else the legacy app trial (plan = trial).
              const trialEnd = pd?.trial_ends_at ?? (u.plan === "trial" ? u.trial_end : null);
              const left = u.effective_status === "trialing" && trialEnd ? daysLeft(trialEnd, now) : null;
              return (
                <Fragment key={u.id}>
                <tr className="border-b border-zinc-800/60 last:border-0 align-top">
                  <td className="px-4 py-3">
                    <div className="font-mono text-zinc-700 dark:text-zinc-200 break-all">{u.email ?? "—"}</div>
                    {u.full_name && <div className="text-xs text-zinc-500">{u.full_name}</div>}
                  </td>
                  <td className="px-4 py-3 text-zinc-400">
                    <div>{planLabel(u.plan)}</div>
                    {u.paddle_status && (
                      <div className="text-xs text-zinc-500">
                        Paddle: {u.paddle_status}
                        {u.paddle_trial_blocked ? " (repeat trial)" : ""}
                        {u.paddle_cancel_scheduled ? " · cancels " + fmtDate(u.paddle_period_end ?? null) : ""}
                      </div>
                    )}
                    {u.manual_until && (
                      <div className="text-xs text-zinc-500">
                        {u.manual_kind === "complimentary" ? "Comp" : "Free"} until {fmtDate(u.manual_until)}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {u.is_admin ? (
                      <span className="chip-ok">admin</span>
                    ) : (
                      // Approved but never had a trial/plan: gating says "expired",
                      // but it's simply "no subscription" yet.
                      <StatusChip
                        status={u.effective_status === "expired" && u.plan === "none" && !u.trial_end ? "no_subscription" : u.effective_status}
                        suffix={left}
                      />
                    )}
                  </td>
                  <td className="px-4 py-3 text-zinc-400 font-mono">{fmtDate(u.approved_at)}</td>
                  {/* trial_end is only meaningful while the plan IS a trial. compute_access()
                      ignores it for pro_* plans, and admin_grant_plan upgrades a user without
                      clearing the old date — so rendering it unconditionally made paid accounts
                      look like expired trials. Every other consumer (sidebar chip, subscription
                      page, extension side panel) already guards on the status; this one did not.
                      Paddle trials use Paddle's own trial end (trialEnd above), which is only
                      set while the Paddle subscription is trialing. */}
                  <td className="px-4 py-3 text-zinc-400 font-mono" title={pd?.trial_ends_at ? `Paddle (${pd.source})` : undefined}>
                    {fmtDate(trialEnd)}
                  </td>
                  <td className="px-4 py-3 text-zinc-400 font-mono" title={pd ? `Paddle (${pd.source})` : undefined}>
                    {pd?.next_billed_at ? fmtDate(pd.next_billed_at) : "—"}
                    {pd && !pd.next_billed_at && pd.scheduled_change && (
                      <div className="text-xs text-zinc-500 font-sans">{pd.scheduled_change === "cancel" ? "cancels" : pd.scheduled_change}</div>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {u.is_admin ? (
                      <div className="text-right text-xs text-zinc-500">—</div>
                    ) : (
                      <div className="flex flex-wrap justify-end gap-1.5 text-xs">
                        {!u.approved && (
                          <button className="btn-primary" disabled={busy} onClick={() => approve(u)}>
                            {busy ? "…" : "Approve"}
                          </button>
                        )}
                        {u.approved && !suspended && (
                          <>
                            <button className="btn-ghost" disabled={busy} onClick={() => freeAccess(u)}>Free access</button>
                            <button className="btn-ghost" disabled={busy} onClick={() => grant(u, "pro_monthly", 1)}>+Monthly</button>
                            <button className="btn-ghost" disabled={busy} onClick={() => grant(u, "pro_yearly", 12)}>+Yearly</button>
                            <button className="btn-ghost" disabled={busy} onClick={() => suspend(u)}>Suspend</button>
                            <button className="btn-ghost" disabled={busy} onClick={() => revoke(u)}>Remove</button>
                          </>
                        )}
                        {suspended && (
                          <button className="btn-primary" disabled={busy} onClick={() => restore(u)}>
                            {busy ? "…" : "Restore"}
                          </button>
                        )}
                        {u.approved && !suspended && (
                          <button className="btn-ghost" disabled={busy} onClick={() => { setNotice(null); setDaysFor(u.id); }}>
                            Manage days
                          </button>
                        )}
                        <button className="btn-ghost" disabled={busy} onClick={() => setBillingFor(open ? null : u.id)}>
                          {open ? "Hide billing" : "Billing"}
                        </button>
                        <button className="btn-ghost text-danger-500" disabled={busy} onClick={() => remove(u)}>Delete</button>
                      </div>
                    )}
                  </td>
                </tr>
                {open && !u.is_admin && (
                  <tr className="border-b border-zinc-800/60">
                    <td colSpan={7} className="px-4 py-4">
                      <AdminBilling
                        userId={u.id}
                        email={u.email}
                        legacyTrialEnd={u.plan === "trial" ? u.trial_end : null}
                        onChanged={load}
                        refreshKey={version}
                      />
                    </td>
                  </tr>
                )}
                </Fragment>
              );
            })}
            {shown.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-6 text-center text-zinc-500">
                  No users in this view.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
