"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { keywordHits, keywordMatches, loadKeywords, parseKeywords, saveKeywords, type ListingText } from "@/lib/keywordWatch";

/**
 * Create Product -> [Keywords]: the owner's saved watch-list of words, checked
 * against every design's listing (title, main tag, supporting tags,
 * description). The list is saved in this browser the moment a keyword is
 * added or removed, so it is checked again on every batch. The button shows
 * how many designs contain at least one of them.
 */
export function KeywordCheck({
  designs,
  onOpenDesign,
}: {
  designs: { id: number; name: string; listing: ListingText }[];
  onOpenDesign: (id: number) => void;
}) {
  const [keywords, setKeywords] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  // Results appear only after Search; adding/removing a keyword or a change in
  // the batch clears them, so what is shown is never out of date.
  const [searched, setSearched] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => setKeywords(loadKeywords()), []);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const update = (next: string[]) => { setKeywords(next); saveKeywords(next); setSearched(false); };
  function add() {
    const added = parseKeywords(draft);
    if (added.length === 0) return;
    update(parseKeywords([...keywords, ...added].join(",")));
    setDraft("");
  }

  const items = useMemo(() => designs.map((d) => ({ id: String(d.id), listing: d.listing })), [designs]);
  const hits = useMemo(() => keywordHits(keywords, items), [keywords, items]);
  const nameOf = useMemo(() => new Map(designs.map((d) => [String(d.id), d.name])), [designs]);
  const listingOf = useMemo(() => new Map(designs.map((d) => [String(d.id), d.listing])), [designs]);
  const flagged = useMemo(() => new Set([...hits.values()].flat()).size, [hits]);
  useEffect(() => setSearched(false), [items]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        className="cp-pill"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        title={keywords.length ? `Checking: ${keywords.join(", ")}` : "Check your designs for keywords"}
      >
        <Search className="h-4 w-4" aria-hidden />
        Keywords
        {keywords.length > 0 && (
          <span
            className={`rounded-full px-2 py-0.5 text-xs font-bold ${searched && flagged > 0 ? "bg-warn-500/20 text-warn-600 dark:text-warn-500" : "bg-ink-700 text-zinc-500 dark:text-zinc-400"}`}
            aria-label={searched ? `${flagged} design${flagged === 1 ? "" : "s"} contain a keyword` : `${keywords.length} saved keyword${keywords.length === 1 ? "" : "s"}`}
          >
            {searched ? flagged : keywords.length}
          </span>
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Keyword check"
          className="absolute right-0 top-[calc(100%+8px)] z-40 w-[min(440px,calc(100vw-2rem))] space-y-3 rounded-2xl border border-zinc-200 bg-white p-4 text-[13px] text-zinc-700 shadow-xl shadow-black/10 dark:border-white/10 dark:bg-ink-900 dark:text-zinc-200 dark:shadow-black/40"
        >
          <div>
            <p className="font-semibold text-zinc-900 dark:text-zinc-100">Keyword check</p>
            <p className="mt-0.5 text-xs text-zinc-500">
              Add the words to look for, then press Search to see which designs have them in the title, tags or description. Saved in this browser.
            </p>
          </div>

          <div className="flex gap-2">
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
              placeholder="Add keywords - separate with commas"
              aria-label="Add keywords"
              className="input flex-1"
            />
            <button type="button" className="cp-pill" onClick={add} disabled={!draft.trim()}>
              Add
            </button>
          </div>

          {keywords.length === 0 ? (
            <p className="text-xs text-zinc-500">No keywords yet. Add one or more above.</p>
          ) : (
            <ul className="max-h-[320px] space-y-2 overflow-y-auto pr-1">
              {keywords.map((k) => {
                const ids = hits.get(k) ?? [];
                return (
                  <li key={k} className="rounded-xl bg-ink-800/60 px-3 py-2">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-zinc-900 dark:text-zinc-100">{k}</span>
                      {searched && (
                        <span className={`text-xs ${ids.length ? "text-warn-600 dark:text-warn-500" : "text-zinc-500"}`}>
                          {ids.length ? `found in ${ids.length} design${ids.length === 1 ? "" : "s"}` : "not found"}
                        </span>
                      )}
                      <span className="flex-1" />
                      <button
                        type="button"
                        onClick={() => update(keywords.filter((x) => x !== k))}
                        aria-label={`Remove ${k}`}
                        title="Remove this keyword"
                        className="grid h-6 w-6 place-items-center rounded-md text-zinc-500 hover:bg-danger-500/10 hover:text-danger-500"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden />
                      </button>
                    </div>
                    {searched && ids.length > 0 && (
                      <ul className="mt-2 space-y-2">
                        {ids.map((id) => (
                          <li key={id} className="space-y-1">
                            <button
                              type="button"
                              onClick={() => { onOpenDesign(Number(id)); setOpen(false); }}
                              title="Open this design"
                              className="rounded-md bg-ink-700 px-2 py-0.5 font-mono text-xs text-zinc-800 hover:bg-ink-600 dark:text-zinc-100"
                            >
                              {nameOf.get(id)}
                            </button>
                            {keywordMatches(k, listingOf.get(id)!).map((m, i) => (
                              <p key={i} className="pl-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                                <span className="mr-1.5 font-semibold text-zinc-600 dark:text-zinc-300">{m.field}:</span>
                                {m.before}
                                <mark className="rounded bg-warn-500/25 px-0.5 font-semibold text-zinc-900 dark:text-zinc-100">{m.match}</mark>
                                {m.after}
                              </p>
                            ))}
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {keywords.length > 0 && (
            <div className="flex items-center gap-3">
              <button type="button" className="cp-pill cp-pill-primary" onClick={() => setSearched(true)}>
                <Search className="h-4 w-4" aria-hidden />
                Search
              </button>
              {searched && (
                <span className="text-xs text-zinc-500">
                  {flagged
                    ? `${flagged} of ${designs.length} design${designs.length === 1 ? "" : "s"} contain a keyword.`
                    : `None of the ${designs.length} design${designs.length === 1 ? "" : "s"} contain these keywords.`}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
