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
