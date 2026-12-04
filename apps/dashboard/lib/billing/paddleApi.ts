// Paddle Billing API client. SERVER-ONLY: uses PADDLE_API_KEY.
//
// Every real billing change (create checkout transaction, cancel, pause,
// resume, move a trial's end) goes through here. The database is NOT written
// directly as a result: Paddle confirms each change with a webhook, and
// paddle_apply_event() records it. That keeps Paddle the single source of
// billing truth and our rows a faithful mirror of it.

import "server-only";
import { paddleApiBase } from "@/lib/billing/paddle";

export class PaddleApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export function paddleConfigured(): boolean {
  return !!process.env.PADDLE_API_KEY;
}

export async function paddleRequest<T = unknown>(
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
): Promise<T> {
  const apiKey = process.env.PADDLE_API_KEY;
  if (!apiKey) throw new PaddleApiError(503, "PADDLE_API_KEY is not set");

  const res = await fetch(`${paddleApiBase()}${path}`, {
    method,
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const json = (await res.json().catch(() => null)) as
    | { data?: T; error?: { detail?: string; code?: string } }
    | null;
  if (!res.ok) {
    const detail = json?.error?.detail || json?.error?.code || `HTTP ${res.status}`;
    throw new PaddleApiError(res.status, `Paddle: ${detail}`);
  }
  return json?.data as T;
}

/** Paddle ids are opaque prefixed tokens; refuse anything else in a URL path. */
export function assertPaddleId(id: unknown, prefix: "sub" | "ctm" | "txn" | "pri"): string {
  if (typeof id !== "string" || !new RegExp(`^${prefix}_[a-z0-9]{10,40}$`).test(id)) {
    throw new PaddleApiError(400, `invalid ${prefix} id`);
  }
  return id;
}

export interface PaddleSubscription {
  id: string;
  status: string;
  customer_id: string;
  next_billed_at: string | null;
  canceled_at: string | null;
  paused_at: string | null;
  current_billing_period: { starts_at: string; ends_at: string } | null;
  scheduled_change: { action: string; effective_at: string; resume_at: string | null } | null;
  management_urls?: { update_payment_method: string | null; cancel: string } | null;
  billing_cycle?: { interval: string; frequency: number };
  items?: { trial_dates?: { starts_at: string; ends_at: string } | null }[];
}

export interface PaddleTransaction {
  id: string;
  status: string;
  origin: string;
  billed_at: string | null;
  created_at: string;
  currency_code: string;
  details?: { totals?: { grand_total?: string; total?: string } };
}

export interface PaddlePrice {
  id: string;
  status: string;
  billing_cycle: { interval: string; frequency: number } | null;
  trial_period: { interval: string; frequency: number } | null;
  unit_price?: { amount: string; currency_code: string };
}

export const getPrice = (id: string) =>
  paddleRequest<PaddlePrice>("GET", `/prices/${assertPaddleId(id, "pri")}`);

export const getSubscription = (id: string) =>
  paddleRequest<PaddleSubscription>("GET", `/subscriptions/${assertPaddleId(id, "sub")}`);

/**
 * Several subscriptions in one call (Paddle's list endpoint, `id` filter).
 * Chunked so a long list never builds an oversized URL.
 */
export async function listSubscriptionsByIds(ids: string[]): Promise<PaddleSubscription[]> {
  const valid = [...new Set(ids)].map((id) => assertPaddleId(id, "sub"));
  const out: PaddleSubscription[] = [];
  for (let i = 0; i < valid.length; i += 50) {
    const chunk = valid.slice(i, i + 50);
    const page = await paddleRequest<PaddleSubscription[]>(
      "GET",
      `/subscriptions?id=${chunk.join(",")}&per_page=${chunk.length}`,
    );
    out.push(...(page ?? []));
  }
  return out;
}

export const listSubscriptionTransactions = (id: string, perPage = 10) =>
  paddleRequest<PaddleTransaction[]>(
    "GET",
    `/transactions?subscription_id=${assertPaddleId(id, "sub")}&order_by=created_at[DESC]&per_page=${perPage}`,
  );

export const cancelSubscription = (id: string, effectiveFrom: "next_billing_period" | "immediately") =>
  paddleRequest<PaddleSubscription>("POST", `/subscriptions/${assertPaddleId(id, "sub")}/cancel`, {
    effective_from: effectiveFrom,
  });

export const pauseSubscription = (id: string) =>
  paddleRequest<PaddleSubscription>("POST", `/subscriptions/${assertPaddleId(id, "sub")}/pause`, {
    effective_from: "next_billing_period",
  });

export const resumeSubscription = (id: string) =>
  paddleRequest<PaddleSubscription>("POST", `/subscriptions/${assertPaddleId(id, "sub")}/resume`, {
    effective_from: "immediately",
  });

/** Drops a scheduled cancel/pause, so the subscription simply continues. */
export const removeScheduledChange = (id: string) =>
  paddleRequest<PaddleSubscription>("PATCH", `/subscriptions/${assertPaddleId(id, "sub")}`, {
    scheduled_change: null,
  });

/**
 * Move a TRIALING subscription's first charge (= trial end). do_not_bill so
 * moving the date never creates a charge by itself.
 */
export const setTrialEnd = (id: string, until: Date) =>
  paddleRequest<PaddleSubscription>("PATCH", `/subscriptions/${assertPaddleId(id, "sub")}`, {
    next_billed_at: until.toISOString(),
    proration_billing_mode: "do_not_bill",
  });
