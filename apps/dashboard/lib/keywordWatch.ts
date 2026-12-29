// Watched keywords for Create Product: words the owner wants to check every
// batch for (e.g. a trademark to avoid). The list is a small settings value in
// localStorage; matching is pure and runs in the browser - no listing text is
// stored or sent anywhere by this module.

const KEY = "higgstee.watchKeywords";

/** Split "a, b; c" / new lines into clean, de-duplicated keywords (case-insensitive). */
export function parseKeywords(input: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of input.split(/[,;\n]+/)) {
    const k = part.trim().replace(/\s+/g, " ");
    if (!k || seen.has(k.toLowerCase())) continue;
    seen.add(k.toLowerCase());
    out.push(k);
  }
  return out;
}

export function loadKeywords(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const v = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? parseKeywords(v.filter((x) => typeof x === "string").join(",")) : [];
  } catch {
    return [];
  }
}

export function saveKeywords(keywords: string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(parseKeywords(keywords.join(","))));
  } catch {
    // Storage full / private mode: the list still works for this visit.
  }
}

/** The listing text a keyword is looked for in. */
export interface ListingText {
  title: string;
  description: string;
  primaryTag?: string;
  tags: string[];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Does `keyword` appear in the listing? Case-insensitive, whole words only
 * ("cat" matches "Cat lover", not "catalog"), across title, main tag,
 * supporting tags and description.
 */
export function listingHas(keyword: string, l: ListingText): boolean {
  const k = keyword.trim();
  if (!k) return false;
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escape(k)}(?=$|[^\\p{L}\\p{N}])`, "iu");
  return [l.title, l.description, l.primaryTag ?? "", ...l.tags].some((t) => re.test(t));
}

/** For each keyword, the ids of the designs whose listing contains it. */
export function keywordHits<T extends { id: string; listing: ListingText }>(
  keywords: string[],
  designs: readonly T[],
): Map<string, string[]> {
  return new Map(keywords.map((k) => [k, designs.filter((d) => listingHas(k, d.listing)).map((d) => d.id)]));
}

/** Where a keyword was found: the field, a piece of its text, and the match inside that piece. */
export interface KeywordMatch {
  field: "Title" | "Main tag" | "Tag" | "Description";
  before: string;
  match: string;
  after: string;
}

/**
 * Every place `keyword` appears in the listing (same rule as `listingHas`).
 * Title and tags are shown whole; the description is cut to ~`around`
 * characters each side of the match, with "…" where it was cut.
 */
export function keywordMatches(keyword: string, l: ListingText, around = 40): KeywordMatch[] {
  const k = keyword.trim();
  if (!k) return [];
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${escape(k)})(?=$|[^\\p{L}\\p{N}])`, "giu");
  const fields: [KeywordMatch["field"], string][] = [
    ["Title", l.title],
    ["Main tag", l.primaryTag ?? ""],
    ...l.tags.map((t) => ["Tag", t] as [KeywordMatch["field"], string]),
    ["Description", l.description],
  ];
  const out: KeywordMatch[] = [];
  for (const [field, text] of fields) {
    for (const m of text.matchAll(re)) {
      const start = (m.index ?? 0) + m[1].length;
      const end = start + m[2].length;
      const cut = field === "Description";
      const from = cut ? Math.max(0, start - around) : 0;
      const to = cut ? Math.min(text.length, end + around) : text.length;
      out.push({
        field,
        before: (from > 0 ? "…" : "") + text.slice(from, start),
        match: text.slice(start, end),
        after: text.slice(end, to) + (to < text.length ? "…" : ""),
      });
    }
  }
  return out;
}
