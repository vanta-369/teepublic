// Pure date maths for the admin "Manage days" modal (no I/O), so the preview
// shown before confirming is exactly what gets sent.

export const DAY_MS = 86_400_000;

export type DayOp = "add" | "subtract" | "set_remaining" | "set_date" | "end_now";

export const DAY_OPS: { op: DayOp; label: string }[] = [
  { op: "add", label: "Add days" },
  { op: "subtract", label: "Subtract days" },
  { op: "set_remaining", label: "Set remaining days" },
  { op: "set_date", label: "Set expiration date" },
  { op: "end_now", label: "End access now" },
];

/**
 * The new end date for an operation.
 *   add           - from the current end (or now, if it already ended) + days
 *   subtract      - current end - days (may land in the past = ends it)
 *   set_remaining - now + days
 *   set_date      - the given date (end of that day, local time)
 *   end_now       - now
 * Returns null when the input is incomplete or invalid.
 */
export function newEndDate(
  op: DayOp,
  currentEnd: Date | null,
  days: number | null,
  date: string | null,
  now: Date,
): Date | null {
  const d = days !== null && Number.isFinite(days) && days > 0 && days <= 3650 ? days : null;
  switch (op) {
    case "add": {
      if (d === null) return null;
      const base = currentEnd && currentEnd > now ? currentEnd : now;
      return new Date(base.getTime() + d * DAY_MS);
    }
    case "subtract":
      if (d === null || !currentEnd) return null;
      return new Date(currentEnd.getTime() - d * DAY_MS);
    case "set_remaining":
      return d === null ? null : new Date(now.getTime() + d * DAY_MS);
    case "set_date": {
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
      const t = new Date(`${date}T23:59:59`);
      return Number.isNaN(t.getTime()) ? null : t;
    }
    case "end_now":
      return now;
  }
}

/** Whole days left, rounded up ("7 days" right after a 7-day trial starts). 0 if ended. */
export function remainingDays(end: Date | null, now: Date): number | null {
  if (!end) return null;
  const ms = end.getTime() - now.getTime();
  return ms <= 0 ? 0 : Math.ceil(ms / DAY_MS);
}

export function latest(...dates: (Date | null | undefined)[]): Date | null {
  let out: Date | null = null;
  for (const d of dates) if (d && (!out || d > out)) out = d;
  return out;
}
