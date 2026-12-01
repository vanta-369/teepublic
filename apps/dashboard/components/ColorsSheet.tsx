"use client";

// The listings view's second sheet - the template's Sheet2_Colors: one row per
// design, one column per product. Cells select, copy and paste like the
// listings table: a column of colours copied from Excel fills down, and each
// name becomes a colour that product really sells (lib/listingSheet
// pasteColorsAt). A T-shirt colour sets every other product on the row to its
// closest match (Black -> Baseball Tee "Black/White"); any other column changes
// just that cell. The arrow in a cell (or double-click / F2) lists the product's
// own colours; a column header's picker sets the whole column.

import { useEffect, useRef, useState } from "react";
import { SLUG_TO_PRODUCT_LABEL } from "@teepublic/shared";
import type { ParsedRow } from "@/lib/parser";
import { paletteFor } from "@/lib/colorPresets";
import {
  COLOR_COLUMNS, LEAD_COLOR_SLUG, colorsToTsv, fillColorsDown, imageOf, pasteColorsAt, restoreColors, setColumnColor, setRowColor, snapshotColors,
  type CellRange, type ColorsSnapshot,
} from "@/lib/listingSheet";
import { colorHexForLabel } from "./ColorsEditor";

export const COLOR_SLUGS = Object.keys(SLUG_TO_PRODUCT_LABEL);
const LAST_COL = COLOR_COLUMNS.length - 1;
const HISTORY_MAX = 100;

type Pos = { r: number; c: number };

export function ColorsSheet({
  rows, previewUrls, onChange,
}: {
  rows: ParsedRow[];
  previewUrls: Map<string, string>;
  onChange: (rows: ParsedRow[]) => void;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  // Starts on the first t_shirt_color cell, so Ctrl+V works straight away.
  const [anchor, setAnchor] = useState<Pos>({ r: 0, c: 1 });
  const [active, setActive] = useState<Pos>({ r: 0, c: 1 });
  const [note, setNote] = useState<string | null>(null);
  const dragging = useRef(false);
  const undo = useRef<ColorsSnapshot[]>([]);
  const redo = useRef<ColorsSnapshot[]>([]);

  const last = rows.length - 1;
  const sel: CellRange = {
    r0: Math.min(anchor.r, active.r), r1: Math.max(anchor.r, active.r),
    c0: Math.min(anchor.c, active.c), c1: Math.max(anchor.c, active.c),
  };
  const inSel = (r: number, c: number) => r >= sel.r0 && r <= sel.r1 && c >= sel.c0 && c <= sel.c1;

  const focusGrid = () => gridRef.current?.focus({ preventScroll: true });
  useEffect(() => { focusGrid(); }, []);

  function commit(next: ParsedRow[]) {
    undo.current.push(snapshotColors(rows));
    if (undo.current.length > HISTORY_MAX) undo.current.shift();
    redo.current = [];
    onChange(next);
  }
  function stepHistory(from: typeof undo, to: typeof undo) {
    const snap = from.current.pop();
    if (!snap) return;
    to.current.push(snapshotColors(rows));
    onChange(restoreColors(rows, snap));
  }

  function select(p: Pos, extend = false) {
    const q = { r: Math.max(0, Math.min(last, p.r)), c: Math.max(0, Math.min(LAST_COL, p.c)) };
    if (!extend) setAnchor(q);
    setActive(q);
    requestAnimationFrame(() =>
      gridRef.current?.querySelector(`[data-cell="${q.r}:${q.c}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" }));
  }

  const setCellColor = (r: number, slug: string, label: string) =>
    commit(rows.map((row, i) => (i === r ? setRowColor(row, slug, label) : row)));

  function pasteText(text: string) {
    const { rows: next, dropped, unknown } = pasteColorsAt(rows, sel, text);
    if (next !== rows) commit(next);
    const notes: string[] = [];
    if (unknown.length > 0) {
      notes.push(`Not a colour, left unchanged: ${unknown.slice(0, 5).map((u) => `"${u.slice(0, 30)}"`).join(", ")}${unknown.length > 5 ? ` +${unknown.length - 5} more` : ""}.`);
    }
    if (dropped > 0) notes.push(`${dropped} pasted line${dropped === 1 ? "" : "s"} had no matching design and ${dropped === 1 ? "was" : "were"} left out.`);
    setNote(notes.length > 0 ? notes.join(" ") : null);
  }

  function openPicker(p: Pos) {
    const el = gridRef.current?.querySelector<HTMLSelectElement>(`[data-cell="${p.r}:${p.c}"] select`);
    el?.focus({ preventScroll: true });
    try { el?.showPicker(); } catch { /* the focused list still opens with Alt+Down */ }
  }

  function onGridKey(e: React.KeyboardEvent<HTMLDivElement>) {
    if (rows.length === 0) return;
    if (e.target !== gridRef.current) { // in a colour list
      if (e.key === "Escape") focusGrid();
      return;
    }
    const ctrl = e.ctrlKey || e.metaKey;
    const k = e.key;
    const d = ({ ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] } as Record<string, [number, number]>)[k];
    if (d) {
      e.preventDefault();
      return select(ctrl
        ? { r: d[0] ? (d[0] > 0 ? last : 0) : active.r, c: d[1] ? (d[1] > 0 ? LAST_COL : 0) : active.c }
        : { r: active.r + d[0], c: active.c + d[1] }, e.shiftKey);
    }
    if (k === "Enter") { e.preventDefault(); return select({ r: active.r + (e.shiftKey ? -1 : 1), c: active.c }); }
    if (k === "Tab") { e.preventDefault(); return select({ r: active.r, c: active.c + (e.shiftKey ? -1 : 1) }); }
    if (k === "F2") { e.preventDefault(); return openPicker(active); }
    if (!ctrl) return;
    const key = k.toLowerCase();
    if (key === "a") { e.preventDefault(); setAnchor({ r: 0, c: 0 }); setActive({ r: last, c: LAST_COL }); }
    else if (key === "z" && !e.shiftKey) { e.preventDefault(); stepHistory(undo, redo); }
    else if (key === "y" || (key === "z" && e.shiftKey)) { e.preventDefault(); stepHistory(redo, undo); }
    else if (key === "d") { e.preventDefault(); commit(fillColorsDown(rows, sel)); }
  }

  // Clipboard events go to <body> when a non-editable element has focus (same
  // as ListingSheet). A focused colour list counts as the grid.
  useEffect(() => {
    const mine = () => !!gridRef.current && gridRef.current.contains(document.activeElement);
    const onCopy = (e: ClipboardEvent) => {
      if (!mine()) return;
      e.preventDefault();
      e.clipboardData?.setData("text/plain", colorsToTsv(rows, sel));
    };
    const onPaste = (e: ClipboardEvent) => {
      if (!mine()) return;
      e.preventDefault();
      pasteText(e.clipboardData?.getData("text/plain") ?? "");
    };
    document.addEventListener("copy", onCopy);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("paste", onPaste);
    };
  });

  useEffect(() => {
    const up = () => { dragging.current = false; };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, []);

  function cellDown(e: React.MouseEvent, r: number, c: number) {
    if (e.button !== 0) return;
    e.preventDefault();
    select({ r, c }, e.shiftKey);
    dragging.current = true;
    focusGrid();
  }
  function colDown(e: React.MouseEvent, c: number) {
    if (e.button !== 0) return;
    e.preventDefault();
    setAnchor((a) => ({ r: 0, c: e.shiftKey ? a.c : c }));
    setActive({ r: Math.max(0, last), c });
    focusGrid();
  }

  return (
    <div>
      {note && <div className="hs-note mb-2" onClick={() => setNote(null)} title="Dismiss">{note}</div>}
      <div ref={gridRef} tabIndex={0} onKeyDown={onGridKey} className="hs-grid overflow-x-auto outline-none select-none">
        <table className="border-separate border-spacing-0 text-sm" style={{ tableLayout: "fixed", width: 52 + 150 + COLOR_SLUGS.length * 170 }}>
          <colgroup>
            <col style={{ width: 52 }} />
            <col style={{ width: 150 }} />
            {COLOR_SLUGS.map((s) => <col key={s} style={{ width: 170 }} />)}
          </colgroup>
          <thead className="sticky z-20" style={{ top: 0 }}>
            <tr>
              <th className="hs-th-corner sticky left-0 z-30">#</th>
              <th className="hs-th" onMouseDown={(e) => colDown(e, 0)}>filename</th>
              {COLOR_SLUGS.map((slug, i) => (
                <th
                  key={slug}
                  className="hs-th"
                  onMouseDown={(e) => colDown(e, i + 1)}
                  title={slug === LEAD_COLOR_SLUG ? "Picks a matching colour for every product - click to select the column" : "Click to select the column"}
                >
                  <div className="flex flex-col gap-1">
                    <span className="truncate">{slug}_color{slug === LEAD_COLOR_SLUG ? " ★" : ""}</span>
                    {/* Whole column at once. */}
                    <div onMouseDown={(e) => e.stopPropagation()}>
                      <ColorSelect
                        slug={slug}
                        value=""
                        placeholder="All rows…"
                        onPick={(label) => { commit(setColumnColor(rows, slug, label)); focusGrid(); }}
                      />
                    </div>
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => {
              const image = imageOf(row);
              const enabled = new Set(row.metadata.enabledProducts ?? []);
              const preview = previewUrls.get(image);
              const cellProps = (c: number) => ({
                "data-cell": `${r}:${c}`,
                "data-sel": inSel(r, c) ? "1" : undefined,
                onMouseDown: (e: React.MouseEvent) => cellDown(e, r, c),
                onMouseEnter: () => { if (dragging.current) setActive({ r, c }); },
              });
              return (
                <tr key={image}>
                  <td className="hs-rownum">{row.rowNumber || r + 1}</td>
                  <td className="hs-td" {...cellProps(0)}>
                    {active.r === r && active.c === 0 && <div className="hs-active" />}
                    <div className="flex items-center gap-2 px-2">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      {preview && <img src={preview} alt="" draggable={false} className="h-7 w-7 shrink-0 rounded object-contain" />}
                      <span className="hs-cell">{image}</span>
                    </div>
                  </td>
                  {COLOR_SLUGS.map((slug, i) => {
                    const c = i + 1;
                    const off = enabled.size > 0 && !enabled.has(SLUG_TO_PRODUCT_LABEL[slug]);
                    const value = row.metadata.productColors?.[slug] ?? "";
                    return (
                      <td
                        key={slug}
                        className="hs-td"
                        {...cellProps(c)}
                        onDoubleClick={() => openPicker({ r, c })}
                        title={off ? "This product is off for this design" : undefined}
                      >
                        {active.r === r && active.c === c && <div className="hs-active" />}
                        <div className="flex items-center gap-1.5 px-1.5" style={off ? { opacity: 0.45 } : undefined}>
                          <span
                            className="h-3.5 w-3.5 shrink-0 rounded-full ring-1 ring-black/15"
                            style={{ background: value ? colorHexForLabel(value) : "transparent" }}
                            aria-hidden
                          />
                          <span className="hs-cell flex-1">{value || "-"}</span>
                          {/* Only the arrow opens the list; the rest of the cell selects. */}
                          <span className="relative z-[2] h-5 w-5 shrink-0" onMouseDown={(e) => e.stopPropagation()}>
                            <svg viewBox="0 0 10 6" className="absolute left-1.5 top-2 h-1.5 w-2 opacity-50" aria-hidden><path d="M0 0h10L5 6z" fill="currentColor" /></svg>
                            <select
                              tabIndex={-1}
                              value={value}
                              onFocus={() => select({ r, c })}
                              onChange={(e) => { if (e.target.value) setCellColor(r, slug, e.target.value); focusGrid(); }}
                              className="absolute inset-0 w-full cursor-pointer opacity-0"
                              aria-label={`${slug} colour, ${image}`}
                            >
                              <option value="">-</option>
                              {value && !paletteFor(SLUG_TO_PRODUCT_LABEL[slug]).some((o) => o.label === value) && <option value={value}>{value}</option>}
                              {paletteFor(SLUG_TO_PRODUCT_LABEL[slug]).map((o) => <option key={o.label} value={o.label}>{o.label}</option>)}
                            </select>
                          </span>
                        </div>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="px-6 py-3 text-xs" style={{ color: "var(--hs-muted)" }}>
        <kbd className="hs-kbd">Ctrl+V</kbd> paste colours from Excel - each one is matched to a colour the product sells. ★ A <b>t_shirt_color</b> fills every product with its matching colour; other columns change only that cell. Click a header, then paste one colour for the whole column. <kbd className="hs-kbd">Ctrl+Z</kbd> undo.
      </p>
    </div>
  );
}

/** A product's own colours, with a swatch of the current one. */
function ColorSelect({
  slug, value, placeholder, onPick,
}: {
  slug: string;
  value: string;
  placeholder?: string;
  onPick: (label: string) => void;
}) {
  const palette = paletteFor(SLUG_TO_PRODUCT_LABEL[slug]);
  const known = !value || palette.some((c) => c.label === value);
  return (
    <div className="flex items-center gap-1.5">
      <span
        className="h-3.5 w-3.5 shrink-0 rounded-full ring-1 ring-black/15"
        style={{ background: value ? colorHexForLabel(value) : "transparent" }}
        aria-hidden
      />
      <select
        value={value}
        onChange={(e) => { if (e.target.value) onPick(e.target.value); }}
        className="w-full min-w-0 truncate rounded bg-transparent py-1 text-sm outline-none"
        style={{ color: "inherit" }}
        aria-label={`${slug} colour`}
      >
        <option value="">{placeholder ?? "-"}</option>
        {!known && <option value={value}>{value}</option>}
        {palette.map((c) => <option key={c.label} value={c.label}>{c.label}</option>)}
      </select>
    </div>
  );
}
