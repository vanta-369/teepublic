// Human labels for an account's access state - one place, so the sidebar
// chip, the Subscription page and the trial-ended page agree.
//
// compute_access() reports an approved account that has never had a trial or
// subscription as 'expired' (it can't use the app). That is correct for
// gating, but must never be SHOWN as "Expired" / "Trial ended": the customer
// simply hasn't subscribed yet. Since migration 0017 there is no automatic
// trial, so this is every newly approved customer.

import type { AccessState } from "@teepublic/shared";

type Lite = Pick<AccessState, "status" | "plan" | "trial_end">;

/** Approved, but never had a trial, a subscription or manual access. */
export function hasNeverSubscribed(a: Lite | null | undefined): boolean {
  return !!a && a.status === "expired" && a.plan === "none" && !a.trial_end;
}

const PAID: Record<string, string> = {
  pro_monthly: "Pro (monthly)",
  pro_quarterly: "Pro (3 months)",
  pro_yearly: "Pro (yearly)",
};

/** Short status label, e.g. for the Subscription page's status card. */
export function statusLabel(a: Lite | null | undefined): string {
  if (!a) return "Unknown";
  switch (a.status) {
    case "trialing":
      return "Free trial";
    case "active":
      return "Active";
    case "expired":
      if (hasNeverSubscribed(a)) return "No subscription";
      return a.plan === "trial" ? "Trial ended" : "Subscription ended";
    case "cancelled":
      return "Access ended";
    case "suspended":
      return "Suspended";
    case "pending_approval":
      return "Awaiting approval";
    case "pending_verification":
      return "Verify your email";
    default:
      return String(a.status).replace(/_/g, " ");
  }
}

/** Plan label; "Complimentary access" for manual access without a plan. */
export function planLabel(a: Lite | null | undefined): string {
  if (!a) return "No plan";
  if (PAID[a.plan]) return PAID[a.plan];
  if (a.plan === "trial") return "Free trial";
  return a.status === "active" || a.status === "trialing" ? "Complimentary access" : "No plan";
}

/** The paid plans a visitor can pick on /pricing (and carry through signup). */
export const SELECTABLE_PLANS = ["pro_monthly", "pro_quarterly", "pro_yearly"] as const;
export type SelectablePlan = (typeof SELECTABLE_PLANS)[number];

export function asSelectablePlan(v: unknown): SelectablePlan | null {
  return typeof v === "string" && (SELECTABLE_PLANS as readonly string[]).includes(v) ? (v as SelectablePlan) : null;
}
