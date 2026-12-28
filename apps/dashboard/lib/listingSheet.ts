// The Create Product listing table: one row per uploaded design image, the
// same six columns as the old upload template's metadata sheet, plus `color`. It produces
// the same ParsedRow[] the spreadsheet parser did, so validation, the design
// cards and buildQueue are unchanged. Each row's `raw` holds the cell text
// (what the table shows) plus `__image`, the stem of the design image the row
// belongs to; `metadata` is derived from them on every edit.
//
// The filename cell is typed/pasted like the others, but it never decides which
// artwork a row uploads: metadata.filename is always the row's own image. A
// filename cell that differs from it is an error (sheetIssues) that blocks Save.

import { SLUG_TO_PRODUCT_LABEL, type DesignMetadata } from "@teepublic/shared";
import { metadataFromRow, stemName, type ParsedRow } from "./parser";
import { applyBasicColor, isColorName, matchProductColor } from "./colorPresets";
import { defaultEnabledProducts, enforceAdultRule } from "./productGroups";

/** Every product type starts in Black; the design card changes it per design. */
const defaultColors = () => applyBasicColor("Black");
/** A row with no colour / no products chosen yet gets the defaults (Black;
 *  every product except Kids). Anything already chosen is kept. */
const withDefaults = (row: ParsedRow): ParsedRow => {
  const m = row.metadata;
  const colors = Object.keys(m.productColors ?? {}).length > 0 ? m.productColors : defaultColors();
  const products = (m.enabledProducts ?? []).length > 0 ? m.enabledProducts : defaultEnabledProducts();
  return colors === m.productColors && products === m.enabledProducts
    ? row
    : { ...row, metadata: { ...m, productColors: colors, enabledProducts: products } };
};

/** The upload template's columns. */
const TEXT_COLUMNS = ["filename", "title", "primary_tag", "description", "adult_content", "supporting_tags"] as const;
/** The table's columns: the template's, then `color` - the design's T-shirt
 *  colour. It is not text of its own: it shows productColors.t_shirt, and
 *  writing it matches every product (the Colors sheet shows the result). */
export const SHEET_COLUMNS = [...TEXT_COLUMNS, "color"] as const;
export type SheetColumn = (typeof SHEET_COLUMNS)[number];
export type SheetCells = Record<SheetColumn, string>;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The cell text for a row - from `raw` when the table wrote it, else rebuilt
 *  from the metadata (rows saved by the old spreadsheet flow). */
export function cellsOf(row: ParsedRow): SheetCells {
  const raw = row.raw as Partial<Record<SheetColumn, unknown>>;
  if (!TEXT_COLUMNS.every((c) => typeof raw[c] === "string")) return cellsFromMetadata(row.metadata);
  return { ...Object.fromEntries(TEXT_COLUMNS.map((c) => [c, raw[c]])), color: row.metadata.productColors?.[LEAD_COLOR_SLUG] ?? "" } as SheetCells;
}

/** The stem of the design image this row belongs to (not the typed filename). */
export function imageOf(row: ParsedRow): string {
  const img = (row.raw as { __image?: unknown }).__image;
  return typeof img === "string" ? img : stemName(row.metadata.filename);
}

export function cellsFromMetadata(m: DesignMetadata): SheetCells {
  return {
    filename:        m.filename,
    title:           m.title,
    primary_tag:     m.primaryTag ?? "",
    description:     m.description,
    adult_content:   m.matureContent ? "Yes" : "No",
    supporting_tags: m.tags.join(", "),
    color:           m.productColors?.[LEAD_COLOR_SLUG] ?? "",
  };
}

function withCells(row: ParsedRow, cells: SheetCells, image = imageOf(row)): ParsedRow {
  return {
    ...row,
    raw: { ...cells, __image: image },
    // filename = the row's own image, whatever the cell says. Colors and enabled
    // products aren't table columns - keep what the design card set for this row.
    // An adult design never keeps Kids products (enforceAdultRule).
    metadata: enforceAdultRule(metadataFromRow({ ...cells, filename: image }, row.metadata.productColors ?? {}, row.metadata.enabledProducts ?? [])),
  };
}

export function setCell(row: ParsedRow, col: SheetColumn, value: string): ParsedRow {
  // Blank or not a colour: the row keeps the colours it has.
  if (col === "color") return value.trim() ? writeColors(row, { [LEAD_COLOR_SLUG]: value }, new Set()) : row;
  return withCells(row, { ...cellsOf(row), [col]: value });
}

/** After a design card edits the metadata directly, bring the cells back in line
 *  (the typed filename stays as it was). */
export function syncCellsFromMetadata(row: ParsedRow): ParsedRow {
  return { ...row, raw: { ...cellsFromMetadata(row.metadata), filename: cellsOf(row).filename, __image: imageOf(row) } };
}

/** Exactly one row per image, in filename order (1, 2, … 10 - not 1, 10, 2).
 *  A row whose image is still there keeps everything typed into it. */
export function syncRowsToImages(rows: ParsedRow[], images: Map<string, { originalName: string }>): ParsedRow[] {
  const byImage = new Map(rows.map((r) => [imageOf(r), r]));
  return [...images.entries()]
    // By stem, so a renamed duplicate sits after its original (1, 1 (2), 2).
    .sort(([a], [b]) => collator.compare(a, b))
    .map(([stem], i): ParsedRow => {
      const prev = byImage.get(stem);
      if (prev) return { ...withCells(withDefaults(prev), cellsOf(prev), stem), rowNumber: i + 1 };
      // A new row starts with its image's name in the filename cell; whatever is
      // pasted over it is checked against the image by sheetIssues.
      const base: ParsedRow = { rowNumber: 0, raw: {}, metadata: metadataFromRow({ filename: stem }, defaultColors(), defaultEnabledProducts()) };
      return { ...withCells(base, { ...cellsOf(base), filename: stem, adult_content: "No" }, stem), rowNumber: i + 1 };
    });
}

/** Fill the table from an uploaded listings spreadsheet (parseSpreadsheet's
 *  rows). Each sheet row goes to the design whose name matches its filename
 *  (`1` or `1.png` for 1.png); designs with no sheet row keep what they had.
 *  Colours and products the design card already set are kept unless the sheet
 *  gives its own. Returns exactly one row per image, like syncRowsToImages. */
export function applySheetRows(
  rows: ParsedRow[],
  sheet: ParsedRow[],
  images: Map<string, { originalName: string }>,
): ParsedRow[] {
  const fromSheet = new Map<string, ParsedRow>();
  for (const s of sheet) {
    const stem = stemName(s.metadata.filename);
    if (stem && images.has(stem) && !fromSheet.has(stem)) fromSheet.set(stem, s);
  }
  const byImage = new Map(rows.map((r) => [imageOf(r), r]));
  const merged: ParsedRow[] = [...images.keys()].flatMap((stem) => {
    const s = fromSheet.get(stem);
    const prev = byImage.get(stem);
    if (!s) return prev ? [prev] : [];
    const colors = Object.keys(s.metadata.productColors ?? {}).length > 0 ? s.metadata.productColors : prev?.metadata.productColors;
    const products = (s.metadata.enabledProducts ?? []).length > 0 ? s.metadata.enabledProducts : prev?.metadata.enabledProducts;
    const metadata = { ...s.metadata, productColors: colors ?? {}, enabledProducts: products ?? [] };
    return [{ rowNumber: 0, raw: { ...cellsFromMetadata(s.metadata), __image: stem }, metadata }];
  });
  return syncRowsToImages(merged, images);
}

/** Clipboard text from Excel / Google Sheets -> rows of cells. Tabs split
 *  columns, newlines split rows; a cell that itself holds a line break or tab
 *  comes wrapped in quotes with inner quotes doubled. */
export function parseClipboardGrid(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let i = 0;
  const s = text.replace(/\r\n?/g, "\n");
  while (i <= s.length) {
    let cell = "";
    if (s[i] === '"') {
      // Quoted only if a closing quote is followed by a tab, a newline or the end.
      let j = i + 1;
      let buf = "";
      let closed = false;
      while (j < s.length) {
        if (s[j] === '"' && s[j + 1] === '"') { buf += '"'; j += 2; continue; }
        if (s[j] === '"') {
          if (j + 1 >= s.length || s[j + 1] === "\t" || s[j + 1] === "\n") { closed = true; j++; }
          break;
        }
        buf += s[j++];
      }
      if (closed) { cell = buf; i = j; }
    }
    if (i < s.length && s[i] !== "\t" && s[i] !== "\n") {
      let j = i;
      while (j < s.length && s[j] !== "\t" && s[j] !== "\n") j++;
      cell += s.slice(i, j);
      i = j;
    }
    row.push(cell);
    if (i >= s.length) { out.push(row); break; }
    if (s[i] === "\n") { out.push(row); row = []; }
    i++;
  }
  // Excel ends a copy with a newline - drop the empty row it leaves.
  while (out.length > 0 && out[out.length - 1].every((c) => c === "")) out.pop();
  return out;
}

/** A rectangle of cells: rows r0..r1, columns c0..c1 (indexes into SHEET_COLUMNS), inclusive. */
export interface CellRange { r0: number; r1: number; c0: number; c1: number }

export interface SheetPaste {
  rows: ParsedRow[];
  /** Pasted lines with no design to go to. */
  dropped: number;
  /** Texts pasted as a colour that aren't one (the row keeps its colours). */
  unknown: string[];
}

/** Where one pasted column goes: a table column, or a product's colour. */
type Target = { cell: SheetColumn } | { color: string } | null;

/** The column a pasted header line names, or null. */
function headerTarget(text: string): Target {
  const key = text.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const alias = ({ tags: "supporting_tags", main_tag: "primary_tag", mature_content: "adult_content", colour: "color", colors: "color", colours: "color" } as Record<string, SheetColumn>)[key];
  const cell = alias ?? SHEET_COLUMNS.find((c) => c === key);
  if (cell) return { cell };
  const slug = colorHeader(text);
  return slug && slug !== "filename" ? { color: slug } : null;
}

function writeLine(row: ParsedRow, line: string[], targets: Target[], unknown: Set<string>): ParsedRow {
  const cells = cellsOf(row);
  const colors: Record<string, string> = {};
  line.forEach((value, i) => {
    const t = targets[i];
    if (!t) return;
    if ("color" in t) colors[t.color] = value;
    else if (t.cell === "color") colors[LEAD_COLOR_SLUG] = value;
    else cells[t.cell] = value.trim();
  });
  return writeColors(withCells(row, cells), colors, unknown);
}

/** Write a grid of values with its top-left at (r0, c0), like an Excel paste.
 *  Lines beyond the last image are dropped and counted. */
export function writeGrid(rows: ParsedRow[], r0: number, c0: number, grid: string[][]): SheetPaste {
  const next = rows.slice();
  const unknown = new Set<string>();
  grid.forEach((line, k) => {
    const r = r0 + k;
    if (r >= next.length) return;
    const targets = line.map((_, i): Target => { const cell = SHEET_COLUMNS[c0 + i]; return cell ? { cell } : null; });
    next[r] = writeLine(next[r], line, targets, unknown);
  });
  return { rows: next, dropped: Math.max(0, r0 + grid.length - rows.length), unknown: [...unknown] };
}

/** A whole table pasted WITH its header line (two columns or more, every header
 *  known): columns go by name, from the first design down - or, when it has a
 *  filename column naming designs, each line to its own design. */
function pasteTable(rows: ParsedRow[], r0: number, grid: string[][]): SheetPaste | null {
  const header = grid[0].map((h) => h.trim());
  const targets = header.map(headerTarget);
  if (grid.length < 2 || header.filter(Boolean).length < 2 || header.some((h, i) => h && !targets[i])) return null;
  const lines = grid.slice(1);
  const byImage = new Map(rows.map((r, i) => [imageOf(r), i]));
  const nameAt = targets.findIndex((t) => t && "cell" in t && t.cell === "filename");
  const named = nameAt >= 0 && lines.some((l) => byImage.has(stemName((l[nameAt] ?? "").trim())));
  const next = rows.slice();
  const unknown = new Set<string>();
  let dropped = 0;
  lines.forEach((line, k) => {
    if (line.every((c) => !c.trim())) return;
    const r = named ? byImage.get(stemName((line[nameAt] ?? "").trim())) : r0 + k;
    if (r === undefined || r >= next.length) { dropped++; return; }
    next[r] = writeLine(next[r], line, targets, unknown);
  });
  return { rows: next, dropped, unknown: [...unknown] };
}

/** Paste clipboard text at a selection. One value onto a bigger selection fills
 *  every selected cell (Excel does the same); a table with its header line goes
 *  by column name; anything else starts at the selection's top-left and spreads
 *  down/right. */
export function pasteAt(rows: ParsedRow[], sel: CellRange, text: string): SheetPaste {
  const grid = parseClipboardGrid(text);
  if (grid.length === 0) return { rows, dropped: 0, unknown: [] };
  if (grid.length === 1 && grid[0].length === 1 && (sel.r1 > sel.r0 || sel.c1 > sel.c0)) {
    const fill = Array.from({ length: sel.r1 - sel.r0 + 1 }, () => Array(sel.c1 - sel.c0 + 1).fill(grid[0][0]));
    return writeGrid(rows, sel.r0, sel.c0, fill);
  }
  return pasteTable(rows, sel.r0, grid) ?? writeGrid(rows, sel.r0, sel.c0, grid);
}

/** Paste starting at one cell (the listing table's first version; kept for callers/tests). */
export function pasteIntoRows(
  rows: ParsedRow[], rowIndex: number, col: SheetColumn, text: string,
): SheetPaste {
  return writeGrid(rows, rowIndex, SHEET_COLUMNS.indexOf(col), parseClipboardGrid(text));
}

/** Delete key: empty every selected cell. */
export function clearRange(rows: ParsedRow[], sel: CellRange): ParsedRow[] {
  const blank = Array.from({ length: sel.r1 - sel.r0 + 1 }, () => Array(sel.c1 - sel.c0 + 1).fill(""));
  return writeGrid(rows, sel.r0, sel.c0, blank).rows;
}

/** Ctrl+D: copy the top row of the selection into the rows below it. */
export function fillDown(rows: ParsedRow[], sel: CellRange): ParsedRow[] {
  if (sel.r1 <= sel.r0) return rows;
  const top = cellsOf(rows[sel.r0]);
  const line = SHEET_COLUMNS.slice(sel.c0, sel.c1 + 1).map((c) => top[c]);
  return writeGrid(rows, sel.r0 + 1, sel.c0, Array.from({ length: sel.r1 - sel.r0 }, () => line)).rows;
}

/** Copy a selection as Excel-compatible text (tabs, newlines, quoted when needed). */
export function rangeToTsv(rows: ParsedRow[], sel: CellRange): string {
  const quote = (v: string) => (/[\t\n"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const lines: string[] = [];
  for (let r = sel.r0; r <= sel.r1 && r < rows.length; r++) {
    const cells = cellsOf(rows[r]);
    lines.push(SHEET_COLUMNS.slice(sel.c0, sel.c1 + 1).map((c) => quote(cells[c])).join("\t"));
  }
  return lines.join("\n");
}

/** Undo history: the table text and colours keyed by design image. Restoring by
 *  image (not position) stays correct even if images were added or removed. */
export type CellsSnapshot = Map<string, { cells: SheetCells; colors: Record<string, string> }>;
export const snapshotCells = (rows: ParsedRow[]): CellsSnapshot =>
  new Map(rows.map((r) => [imageOf(r), { cells: cellsOf(r), colors: r.metadata.productColors ?? {} }]));
export function restoreCells(rows: ParsedRow[], snap: CellsSnapshot): ParsedRow[] {
  return rows.map((r) => {
    const s = snap.get(imageOf(r));
    return s ? withCells({ ...r, metadata: { ...r.metadata, productColors: s.colors } }, s.cells) : r;
  });
}

/** Ctrl+Enter: put one value in every selected cell (a whole column, a block…). */
export function fillRange(rows: ParsedRow[], sel: CellRange, value: string): ParsedRow[] {
  const grid = Array.from({ length: sel.r1 - sel.r0 + 1 }, () => Array(sel.c1 - sel.c0 + 1).fill(value));
  return writeGrid(rows, sel.r0, sel.c0, grid).rows;
}

/** The fill handle: drag the selection's corner down to `toRow` and the
 *  selected rows repeat into the new ones (one row -> copied into each). */
export function fillHandle(rows: ParsedRow[], sel: CellRange, toRow: number): ParsedRow[] {
  if (toRow <= sel.r1) return rows;
  const height = sel.r1 - sel.r0 + 1;
  const lines = Array.from({ length: toRow - sel.r1 }, (_, k) => {
    const src = cellsOf(rows[sel.r0 + ((sel.r1 + 1 + k - sel.r0) % height)]);
    return SHEET_COLUMNS.slice(sel.c0, sel.c1 + 1).map((c) => src[c]);
  });
  return writeGrid(rows, sel.r1 + 1, sel.c0, lines).rows;
}

export const COLUMN_LABELS: Record<SheetColumn, string> = {
  filename: "filename", title: "title", primary_tag: "primary tag",
  description: "description", adult_content: "adult content", supporting_tags: "supporting tags", color: "color",
};

export interface SheetIssue { row: number; col: SheetColumn; message: string }

/** What blocks Save (and Send): every column filled on every row, adult content
 *  a yes/no, and the filename the same as THAT ROW's design image name (30 for
 *  30.png; "30.png" typed is fine too). `row` is the table row index (0-based). */
export function sheetIssues(rows: ParsedRow[], imageStems: Set<string>): SheetIssue[] {
  const issues: SheetIssue[] = [];
  rows.forEach((row, r) => {
    const cells = cellsOf(row);
    const image = imageOf(row);
    if (!imageStems.has(image)) {
      issues.push({ row: r, col: "filename", message: `design "${image}" has no image` });
    } else if (cells.filename.trim() && stemName(cells.filename) !== image) {
      issues.push({ row: r, col: "filename", message: `filename "${cells.filename}" is not this design's name "${image}"` });
    }
    for (const col of TEXT_COLUMNS) {
      const v = cells[col].trim();
      if (!v) issues.push({ row: r, col, message: `${COLUMN_LABELS[col]} is empty` });
      else if (col === "adult_content" && !/^(yes|no|y|n|true|false|1|0)$/i.test(v)) {
        issues.push({ row: r, col, message: `adult content must be Yes or No (not "${v}")` });
      }
    }
  });
  return issues;
}

/** Which step of Create Product (From spreadsheet) to show. Derived from the
 *  batch, never stored, so a reload lands on the same step. */
export type CreatePhase = "upload" | "listings" | "configure";
export function createPhase(imageCount: number, issueCount: number): CreatePhase {
  if (imageCount === 0) return "upload";
  return issueCount > 0 ? "listings" : "configure";
}

/** Column names of the TeePublic upload template, in order - the export's header row. */
export const EXPORT_HEADERS = ["filename", "title", "Primary_tag", "description", "adult_content", "supporting_tags"] as const;

/** The table as spreadsheet rows (header first), exactly as typed - for Export. */
export function rowsToSheetData(rows: ParsedRow[]): string[][] {
  return [[...EXPORT_HEADERS], ...rows.map((r) => TEXT_COLUMNS.map((c) => cellsOf(r)[c]))];
}

// ── Colors sheet (the template's Sheet2_Colors) ─────────────────────────────

/** The colour column a T-shirt pick drives: choosing a T-shirt colour sets every
 *  product to its own closest TeePublic colour (Black -> Baseball Tee "Black/White"). */
export const LEAD_COLOR_SLUG = "t_shirt";

/** Set one product's colour on a row. On the T-shirt column the other products
 *  follow with their matched colours; on any other column only that cell moves. */
export function setRowColor(row: ParsedRow, slug: string, label: string): ParsedRow {
  const current = row.metadata.productColors ?? {};
  const productColors = slug === LEAD_COLOR_SLUG
    ? { ...current, ...applyBasicColor(label), [slug]: label }
    : { ...current, [slug]: label };
  return { ...row, metadata: { ...row.metadata, productColors } };
}

/** The same colour for one product on every row (the column header's picker). */
export function setColumnColor(rows: ParsedRow[], slug: string, label: string): ParsedRow[] {
  return rows.map((r) => setRowColor(r, slug, label));
}

/** The Colors sheet's columns: the design's name, then one per product. */
export const COLOR_COLUMNS: readonly string[] = ["filename", ...Object.keys(SLUG_TO_PRODUCT_LABEL)];

/** Which colour column a pasted header names ("hoodie_color", "Kids Hoodie",
 *  "filename"; a plain "color" is the T-shirt column), or null. */
function colorHeader(text: string): string | null {
  const key = text.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (key === "filename") return key;
  if (/^colou?rs?$/.test(key)) return LEAD_COLOR_SLUG;
  const bare = key.replace(/_colou?rs?$/, "");
  return Object.entries(SLUG_TO_PRODUCT_LABEL)
    .find(([slug, label]) => bare === slug || bare === label.toLowerCase().replace(/[\s-]+/g, "_"))?.[0] ?? null;
}

export interface ColorPaste {
  rows: ParsedRow[];
  /** Pasted lines with no design to go to. */
  dropped: number;
  /** Pasted texts that aren't colours (their cells keep what they had). */
  unknown: string[];
}

/** One line of pasted colours onto a row. The T-shirt's colour goes to every
 *  product first (each gets its own closest match), then the other columns. */
function writeColors(row: ParsedRow, values: Record<string, string>, unknown: Set<string>): ParsedRow {
  const productColors = { ...(row.metadata.productColors ?? {}) };
  const set = (slug: string, text: string) => {
    const label = matchProductColor(text, slug);
    if (label) productColors[slug] = label;
    else unknown.add(text.trim());
  };
  const lead = values[LEAD_COLOR_SLUG]?.trim();
  if (lead) for (const slug of COLOR_COLUMNS.slice(1)) set(slug, lead);
  for (const [slug, text] of Object.entries(values)) if (slug !== LEAD_COLOR_SLUG && text.trim()) set(slug, text);
  return { ...row, metadata: { ...row.metadata, productColors } };
}

/** Paste Excel cells on the Colors sheet (`sel` columns index COLOR_COLUMNS).
 *  Lines fill down from the selection like a title paste; one value fills the
 *  whole selection. A header line picks the columns, and a filename column
 *  sends each line to its own design. Blank cells change nothing. */
export function pasteColorsAt(rows: ParsedRow[], sel: CellRange, text: string): ColorPaste {
  const unknown = new Set<string>();
  const next = rows.slice();
  let dropped = 0;
  let grid = parseClipboardGrid(text);
  if (grid.length === 0) return { rows, dropped, unknown: [] };

  let columns: (string | null)[] = Array.from({ length: Math.max(...grid.map((l) => l.length)) }, (_, i) => COLOR_COLUMNS[sel.c0 + i] ?? null);
  const header = grid[0].map(colorHeader);
  if (header.some(Boolean) && !grid[0].some(isColorName)) {
    // One plain "color" column keeps the column it was pasted on.
    const generic = header.length === 1 && /^colou?rs?$/i.test(grid[0][0].trim());
    if (!generic) columns = header;
    grid = grid.slice(1);
  }

  if (grid.length === 1 && grid[0].length === 1 && columns.length === 1 && (sel.r1 > sel.r0 || sel.c1 > sel.c0)) {
    const slugs = COLOR_COLUMNS.slice(Math.max(1, sel.c0), sel.c1 + 1);
    const values = Object.fromEntries(slugs.map((s) => [s, grid[0][0]]));
    for (let r = sel.r0; r <= sel.r1 && r < next.length; r++) next[r] = writeColors(next[r], values, unknown);
    return { rows: next, dropped, unknown: [...unknown] };
  }

  const nameAt = columns.indexOf("filename");
  const byImage = new Map(rows.map((r, i) => [imageOf(r), i]));
  grid.forEach((line, k) => {
    if (line.every((c) => !c.trim())) return;
    const r = nameAt >= 0 ? byImage.get(stemName((line[nameAt] ?? "").trim())) : sel.r0 + k;
    if (r === undefined || r >= next.length) { dropped++; return; }
    const values: Record<string, string> = {};
    line.forEach((value, i) => { const c = columns[i]; if (c && c !== "filename") values[c] = value; });
    next[r] = writeColors(next[r], values, unknown);
  });
  return { rows: next, dropped, unknown: [...unknown] };
}

/** Copy a Colors-sheet selection as Excel-compatible text. */
export function colorsToTsv(rows: ParsedRow[], sel: CellRange): string {
  return rows.slice(sel.r0, sel.r1 + 1)
    .map((r) => COLOR_COLUMNS.slice(sel.c0, sel.c1 + 1)
      .map((c) => (c === "filename" ? imageOf(r) : r.metadata.productColors?.[c] ?? "")).join("\t"))
    .join("\n");
}

/** Ctrl+D on the Colors sheet: the top row's colours into the rows below. */
export function fillColorsDown(rows: ParsedRow[], sel: CellRange): ParsedRow[] {
  const c0 = Math.max(1, sel.c0);
  if (sel.r1 <= sel.r0 || sel.c1 < c0) return rows;
  const slugs = COLOR_COLUMNS.slice(c0, sel.c1 + 1);
  const top = rows[sel.r0].metadata.productColors ?? {};
  const values = Object.fromEntries(slugs.map((s) => [s, top[s] ?? ""]));
  return rows.map((r, i) => (i > sel.r0 && i <= sel.r1 ? writeColors(r, values, new Set()) : r));
}

/** Undo for the Colors sheet, by design image like snapshotCells. */
export type ColorsSnapshot = Map<string, Record<string, string>>;
export const snapshotColors = (rows: ParsedRow[]): ColorsSnapshot =>
  new Map(rows.map((r) => [imageOf(r), r.metadata.productColors ?? {}]));
export function restoreColors(rows: ParsedRow[], snap: ColorsSnapshot): ParsedRow[] {
  return rows.map((r) => { const c = snap.get(imageOf(r)); return c ? { ...r, metadata: { ...r.metadata, productColors: c } } : r; });
}

/** The colours as the template's Sheet2_Colors rows (header first), for Export. */
export function colorsToSheetData(rows: ParsedRow[], slugs: string[]): string[][] {
  return [
    ["filename", ...slugs.map((s) => `${s}_color`)],
    ...rows.map((r) => [imageOf(r), ...slugs.map((s) => r.metadata.productColors?.[s] ?? "")]),
  ];
}

/**
 * Names for a drop that ADDS to the designs already in the batch. Designs are
 * keyed by filename stem, so two zips that both hold 1.png would otherwise
 * collide and the second would silently replace the first. Here:
 *   - the exact same file again (same stem AND same size) is skipped;
 *   - any other name clash gets a free name: "1 (2).png", "1 (3).png", ...
 * `existing` maps stem -> size of the designs already in the batch.
 */
export function planAddedImages<F extends { name: string; size: number }>(
  existing: ReadonlyMap<string, { size: number }>,
  files: readonly F[],
): { file: F; stem: string; name: string }[] {
  const taken = new Map<string, number>([...existing].map(([s, v]) => [s, v.size]));
  const out: { file: F; stem: string; name: string }[] = [];
  for (const file of files) {
    let stem = stemName(file.name);
    if (!stem) continue;
    if (taken.get(stem) === file.size) continue; // same file again
    let name = file.name;
    if (taken.has(stem)) {
      const dot = file.name.lastIndexOf(".");
      const base = dot > 0 ? file.name.slice(0, dot) : file.name;
      const ext = dot > 0 ? file.name.slice(dot) : "";
      let n = 2;
      while (taken.has(stemName(`${base} (${n})${ext}`))) n++;
      name = `${base} (${n})${ext}`;
      stem = stemName(name);
    }
    taken.set(stem, file.size);
    out.push({ file, stem, name });
  }
  return out;
}
