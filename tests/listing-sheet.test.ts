// The Create Product listing table replaced the uploaded spreadsheet. What it
// must get right is the Excel copy/paste: a column copied from Excel lands one
// value per row, and the rows it produces still validate and queue exactly
// like the parser's did.

import test from "node:test";
import assert from "node:assert/strict";

const { parseClipboardGrid, pasteIntoRows, syncRowsToImages, setCell, cellsOf } = await import(
  "../apps/dashboard/lib/listingSheet.ts"
);
const { validateRows } = await import("../apps/dashboard/lib/validator.ts");
const { sheetIssues } = await import("../apps/dashboard/lib/listingSheet.ts");

const img = (name: string) => [name.replace(/\.\w+$/, "").toLowerCase(), { originalName: name }] as const;
const images = (...names: string[]) => new Map(names.map(img));

test("one row per image, numbered in filename order", () => {
  const rows = syncRowsToImages([], images("10.png", "2.png", "1.png"));
  assert.deepEqual(rows.map((r) => cellsOf(r).filename), ["1", "2", "10"]);
  assert.deepEqual(rows.map((r) => r.rowNumber), [1, 2, 3]);
  assert.equal(cellsOf(rows[0]).adult_content, "No");
});

test("re-syncing keeps what was typed and drops removed images", () => {
  let rows = syncRowsToImages([], images("1.png", "2.png"));
  rows = [setCell(rows[0], "title", "Keep me"), rows[1]];
  rows = syncRowsToImages(rows, images("1.png", "3.png"));
  assert.deepEqual(rows.map((r) => cellsOf(r).filename), ["1", "3"]);
  assert.equal(rows[0].metadata.title, "Keep me");
});

test("an Excel column copy (one per line, trailing newline) fills down", () => {
  const rows = syncRowsToImages([], images("1.png", "2.png", "3.png"));
  const { rows: out, dropped } = pasteIntoRows(rows, 0, "title", "Alpha\r\nBeta\r\nGamma\r\n");
  assert.deepEqual(out.map((r) => r.metadata.title), ["Alpha", "Beta", "Gamma"]);
  assert.equal(dropped, 0);
});

test("pasting from a middle row starts there; extra lines are counted, not written", () => {
  const rows = syncRowsToImages([], images("1.png", "2.png"));
  const { rows: out, dropped } = pasteIntoRows(rows, 1, "title", "B\nC\nD\n");
  assert.deepEqual(out.map((r) => r.metadata.title), ["", "B"]);
  assert.equal(dropped, 2);
});

test("tags, adult content and a multi-column block map onto the metadata", () => {
  const rows = syncRowsToImages([], images("1.png", "2.png"));
  // A block copied WITH the filename column, pasted on the filename cell.
  const block = "1\tTitle A\tdogs\tDesc A\tYes\tdog, puppy, cute\n2\tTitle B\tcats\tDesc B\tNo\tcat;kitten\n";
  const { rows: out } = pasteIntoRows(rows, 0, "filename", block);
  assert.deepEqual(out.map((r) => cellsOf(r).filename), ["1", "2"]); // pasted, and matching the images
  assert.equal(out[0].metadata.primaryTag, "dogs");
  assert.equal(out[0].metadata.matureContent, true);
  assert.equal(out[1].metadata.matureContent, false);
  assert.deepEqual(out[0].metadata.tags, ["dog", "puppy", "cute"]);
  assert.deepEqual(out[1].metadata.tags, ["cat", "kitten"]);
  const v = validateRows(out, new Set(["1", "2"]));
  assert.equal(v.validRows.length, 2);
});

test("clipboard parsing: quoted multi-line cells, and quotes inside plain text", () => {
  assert.deepEqual(parseClipboardGrid('"line one\nline two"\nnext\n'), [["line one\nline two"], ["next"]]);
  assert.deepEqual(parseClipboardGrid('"Funny" shirt\nSay "hi"\n'), [['"Funny" shirt'], ['Say "hi"']]);
  assert.deepEqual(parseClipboardGrid('"a ""quoted"" word"\tb'), [['a "quoted" word', "b"]]);
  assert.deepEqual(parseClipboardGrid(""), []);
});

const { pasteAt, clearRange, fillDown, rangeToTsv, snapshotCells, restoreCells } = await import(
  "../apps/dashboard/lib/listingSheet.ts"
);

test("one copied value pasted onto a selection fills every selected cell", () => {
  const rows = syncRowsToImages([], images("1.png", "2.png", "3.png"));
  const out = pasteAt(rows, { r0: 0, r1: 2, c0: 4, c1: 4 }, "Yes\r\n").rows;
  assert.deepEqual(out.map((r) => r.metadata.matureContent), [true, true, true]);
});

test("copy a block, paste it elsewhere: same text comes back (multi-line cells included)", () => {
  let rows = syncRowsToImages([], images("1.png", "2.png", "3.png", "4.png"));
  rows = pasteAt(rows, { r0: 0, r1: 0, c0: 1, c1: 1 }, 'T1\t"tag\tone"\t"two\nlines"\nT2\tx\ty\n').rows;
  const tsv = rangeToTsv(rows, { r0: 0, r1: 1, c0: 1, c1: 3 });
  const moved = pasteAt(rows, { r0: 2, r1: 2, c0: 1, c1: 1 }, tsv).rows;
  assert.deepEqual(cellsOf(moved[2]), { ...cellsOf(rows[0]), filename: "3" });
  assert.deepEqual(cellsOf(moved[3]), { ...cellsOf(rows[1]), filename: "4" });
});

test("Delete clears the selection (filename too - then it's an error); Ctrl+D fills down", () => {
  let rows = syncRowsToImages([], images("1.png", "2.png", "3.png"));
  rows = pasteAt(rows, { r0: 0, r1: 0, c0: 1, c1: 1 }, "A\nB\nC\n").rows;
  const cleared = clearRange(rows, { r0: 0, r1: 1, c0: 0, c1: 5 });
  assert.deepEqual(cleared.map((r) => [cellsOf(r).filename, r.metadata.title]), [["", ""], ["", ""], ["3", "C"]]);
  assert.ok(sheetIssues(cleared, new Set(["1", "2", "3"])).some((i) => i.row === 0 && i.col === "filename"));
  // The artwork never follows the cell: row 1 still uploads image 1.
  assert.equal(cleared[0].metadata.filename, "1");
  const filled = fillDown(rows, { r0: 0, r1: 2, c0: 1, c1: 1 });
  assert.deepEqual(filled.map((r) => r.metadata.title), ["A", "A", "A"]);
});

test("undo restores by filename, even after a design was removed", () => {
  let rows = syncRowsToImages([], images("1.png", "2.png", "3.png"));
  rows = pasteAt(rows, { r0: 0, r1: 0, c0: 1, c1: 1 }, "A\nB\nC\n").rows;
  const snap = snapshotCells(rows);
  let edited = clearRange(rows, { r0: 0, r1: 2, c0: 1, c1: 1 });
  edited = syncRowsToImages(edited, images("1.png", "3.png"));
  assert.deepEqual(restoreCells(edited, snap).map((r) => r.metadata.title), ["A", "C"]);
});

const { fillRange, fillHandle } = await import("../apps/dashboard/lib/listingSheet.ts");

test("Ctrl+Enter / fill handle: the same word down a whole column", () => {
  const rows = syncRowsToImages([], images("1.png", "2.png", "3.png", "4.png"));
  const col = fillRange(rows, { r0: 0, r1: 3, c0: 2, c1: 2 }, "baseball");
  assert.deepEqual(col.map((r) => r.metadata.primaryTag), ["baseball", "baseball", "baseball", "baseball"]);
  const one = pasteAt(rows, { r0: 0, r1: 0, c0: 1, c1: 1 }, "A\nB\n").rows;
  const dragged = fillHandle(one, { r0: 0, r1: 1, c0: 1, c1: 1 }, 3);
  assert.deepEqual(dragged.map((r) => r.metadata.title), ["A", "B", "A", "B"]);
});


test("save is blocked by any empty column, a bad adult value, or a filename without its image", () => {
  let rows = syncRowsToImages([], images("1.png", "2.png"));
  assert.equal(sheetIssues(rows, new Set(["1", "2"])).length, 8); // 4 empty columns x 2 (adult defaults to No)
  rows = pasteAt(rows, { r0: 0, r1: 0, c0: 1, c1: 1 }, "T\tp\td\tmaybe\tt1, t2, t3\nT\tp\td\tNo\tt1, t2, t3\n").rows;
  assert.deepEqual(sheetIssues(rows, new Set(["1", "2"])).map((i) => [i.row, i.col]), [[0, "adult_content"]]);
  assert.deepEqual(sheetIssues(rows, new Set(["1"])).map((i) => [i.row, i.col]), [[0, "adult_content"], [1, "filename"]]);
});

test("a pasted filename that isn't the row's design name is an error; the artwork stays the row's own", () => {
  let rows = syncRowsToImages([], images("30.png", "31.png"));
  rows = pasteAt(rows, { r0: 0, r1: 0, c0: 0, c1: 0 }, "31\n30.png\n").rows;
  const issues = sheetIssues(rows, new Set(["30", "31"])).filter((i) => i.col === "filename");
  assert.deepEqual(issues.map((i) => i.row), [0, 1]); // "31" on design 30, "30.png" on design 31
  assert.deepEqual(rows.map((r) => r.metadata.filename), ["30", "31"]);
  const fixed = pasteAt(rows, { r0: 0, r1: 0, c0: 0, c1: 0 }, "30\n31.png\n").rows;
  assert.equal(sheetIssues(fixed, new Set(["30", "31"])).filter((i) => i.col === "filename").length, 0);
});

test("every product type starts in Black; a colour the user chose is kept", () => {
  let rows = syncRowsToImages([], images("1.png", "2.png"));
  const colors = rows[0].metadata.productColors ?? {};
  assert.ok(Object.keys(colors).length > 0);
  assert.ok(Object.values(colors).every((c) => /black/i.test(c)), JSON.stringify(colors));
  const slug = Object.keys(colors)[0];
  rows = [{ ...rows[0], metadata: { ...rows[0].metadata, productColors: { ...colors, [slug]: "White" } } }, rows[1]];
  rows = syncRowsToImages(rows, images("1.png", "2.png", "3.png"));
  assert.equal(rows[0].metadata.productColors?.[slug], "White");
  assert.ok(Object.values(rows[2].metadata.productColors ?? {}).every((c) => /black/i.test(c)));
});

const { createPhase } = await import("../apps/dashboard/lib/listingSheet.ts");

test("Create Product step: upload, then listings until the table is complete, then configure", () => {
  assert.equal(createPhase(0, 0), "upload");
  assert.equal(createPhase(0, 5), "upload");
  assert.equal(createPhase(28, 68), "listings");
  assert.equal(createPhase(28, 0), "configure");
});

test("every design starts with all products on except Kids; a chosen set is kept", () => {
  let rows = syncRowsToImages([], images("1.png", "2.png"));
  const on = rows[0].metadata.enabledProducts ?? [];
  assert.ok(on.includes("T-Shirt") && on.includes("Hoodie") && on.includes("Stickers"));
  assert.ok(!on.some((p) => p.startsWith("Kids")), JSON.stringify(on));
  rows = [{ ...rows[0], metadata: { ...rows[0].metadata, enabledProducts: ["Mugs"] } }, rows[1]];
  rows = syncRowsToImages(rows, images("1.png", "2.png"));
  assert.deepEqual(rows[0].metadata.enabledProducts, ["Mugs"]);
});

test("adult content Yes switches the Kids products off", () => {
  let rows = syncRowsToImages([], images("1.png"));
  rows = [{ ...rows[0], metadata: { ...rows[0].metadata, enabledProducts: ["T-Shirt", "Kids", "Kids Hoodie"] } }];
  rows = [setCell(rows[0], "adult_content", "Yes")];
  assert.equal(rows[0].metadata.matureContent, true);
  assert.deepEqual(rows[0].metadata.enabledProducts, ["T-Shirt"]);
});

const { rowsToSheetData } = await import("../apps/dashboard/lib/listingSheet.ts");

test("export: the template's header row, then each row's cells as typed", () => {
  let rows = syncRowsToImages([], images("1.png", "2.png"));
  rows = pasteAt(rows, { r0: 0, r1: 0, c0: 1, c1: 1 }, "T1\ttag1\td1\tYes\ta, b\nT2\ttag2\td2\tNo\tc\n").rows;
  assert.deepEqual(rowsToSheetData(rows), [
    ["filename", "title", "Primary_tag", "description", "adult_content", "supporting_tags"],
    ["1", "T1", "tag1", "d1", "Yes", "a, b"],
    ["2", "T2", "tag2", "d2", "No", "c"],
  ]);
});

test("an uploaded listings sheet fills the matching designs and leaves the table clean", async () => {
  const { applySheetRows } = await import("../apps/dashboard/lib/listingSheet.ts");
  const { metadataFromRow } = await import("../apps/dashboard/lib/parser.ts");
  const sheetRow = (raw: Record<string, unknown>, i: number) => ({ rowNumber: i + 2, raw, metadata: metadataFromRow(raw, {}, []) });
  const sheet = [
    { filename: "2.png", title: "Two", primary_tag: "cat", description: "d2", adult_content: "no", supporting_tags: "a, b" },
    { filename: "1", title: "One", primary_tag: "dog", description: "d1", adult_content: "yes", supporting_tags: "c" },
    { filename: "9.png", title: "No design", primary_tag: "x", description: "x", adult_content: "no", supporting_tags: "x" },
  ].map(sheetRow);
  const imgs = images("1.png", "2.png", "3.png");
  const rows = applySheetRows([], sheet, imgs);
  assert.deepEqual(rows.map((r) => r.metadata.title), ["One", "Two", ""]);
  assert.equal(rows[0].metadata.matureContent, true);
  assert.deepEqual(rows[1].metadata.tags, ["a", "b"]);
  // Defaults still apply (colours / products), and only the design without a row has issues.
  assert.ok(Object.keys(rows[0].metadata.productColors ?? {}).length > 0);
  const issues = sheetIssues(rows, new Set(imgs.keys()));
  assert.ok(issues.length > 0 && issues.every((i) => i.row === 2));
});

test("Colors sheet: a T-shirt colour fills every product with its match, other columns only themselves", async () => {
  const { setRowColor, setColumnColor, colorsToSheetData } = await import("../apps/dashboard/lib/listingSheet.ts");
  const { applyBasicColor } = await import("../apps/dashboard/lib/colorPresets.ts");
  let [row] = syncRowsToImages([], images("1.png"));
  row = setRowColor(row, "t_shirt", "White");
  const matched = applyBasicColor("White");
  assert.equal(row.metadata.productColors.t_shirt, "White");
  for (const [slug, label] of Object.entries(matched)) if (slug !== "t_shirt") assert.equal(row.metadata.productColors[slug], label);
  row = setRowColor(row, "hoodie", "Navy");
  assert.equal(row.metadata.productColors.hoodie, "Navy");
  assert.equal(row.metadata.productColors.t_shirt, "White");
  const rows = setColumnColor(syncRowsToImages([], images("1.png", "2.png")), "hats", "Black");
  assert.deepEqual(rows.map((r) => r.metadata.productColors.hats), ["Black", "Black"]);
  assert.deepEqual(colorsToSheetData(rows, ["hats"]), [["filename", "hats_color"], ["1", "Black"], ["2", "Black"]]);
});

test("every basic colour lands on a colour each product really sells (Shorts has no Navy)", async () => {
  const { applyBasicColor, BASIC_COLORS, paletteFor, resolvePerProductColors } = await import("../apps/dashboard/lib/colorPresets.ts");
  const { SLUG_TO_PRODUCT_LABEL } = await import("../packages/shared/src/index.ts");
  const sells = (slug: string, label: string) => paletteFor(SLUG_TO_PRODUCT_LABEL[slug]).some((c: { label: string }) => c.label === label);
  for (const c of BASIC_COLORS) {
    for (const [slug, label] of Object.entries(applyBasicColor(c.name))) {
      assert.ok(sells(slug, label as string), `${c.name} -> ${slug} "${label}" is not a ${SLUG_TO_PRODUCT_LABEL[slug]} colour`);
    }
  }
  assert.deepEqual(paletteFor("Shorts").map((c: { label: string }) => c.label), ["Heather", "Black", "Military Green", "Creme"]);
  // A stale saved colour is corrected before it is queued.
  const fixed = resolvePerProductColors({ shorts: "Navy" });
  assert.ok(sells("shorts", fixed.shorts), `Navy on shorts became "${fixed.shorts}"`);
});

test("product toggles use the colour list's names (Long Sleeve T-Shirt), and old saves are renamed", async () => {
  const { defaultEnabledProducts, enforceAdultRule } = await import("../apps/dashboard/lib/productGroups.ts");
  const { SLUG_TO_PRODUCT_LABEL } = await import("../packages/shared/src/index.ts");
  const labels = new Set(Object.values(SLUG_TO_PRODUCT_LABEL));
  const apparel = ["T-Shirt", "Hoodie", "Tank", "Crewneck", "Long Sleeve T-Shirt", "Baseball Tee", "Shorts", "Hats", "Bags"];
  for (const p of apparel) assert.ok(defaultEnabledProducts().includes(p) && labels.has(p), p);
  const fixed = enforceAdultRule({ matureContent: false, enabledProducts: ["T-Shirt", "Long Sleeve"] });
  assert.deepEqual(fixed.enabledProducts, ["T-Shirt", "Long Sleeve T-Shirt"]);
});

// ── Pasting colours on the Colors sheet ─────────────────────────────────────

const { pasteColorsAt, colorsToTsv, fillColorsDown, snapshotColors, restoreColors, COLOR_COLUMNS } = await import("../apps/dashboard/lib/listingSheet.ts");
const { paletteFor, isColorName, matchProductColor } = await import("../apps/dashboard/lib/colorPresets.ts");
const { SLUG_TO_PRODUCT_LABEL: SLUGS } = await import("../packages/shared/src/index.ts");
const at = (r: number, slug: string) => ({ r0: r, r1: r, c0: COLOR_COLUMNS.indexOf(slug), c1: COLOR_COLUMNS.indexOf(slug) });
const colorsOf = (rows: { metadata: { productColors?: Record<string, string> } }[], slug: string) => rows.map((r) => r.metadata.productColors?.[slug]);

test("a T-shirt colour column pasted from Excel fills down and matches every product", () => {
  const rows = syncRowsToImages([], images("1.png", "2.png", "3.png"));
  const out = pasteColorsAt(rows, at(0, "t_shirt"), "white\r\n NAVY \r\nred\r\nBlack\r\n");
  assert.deepEqual(colorsOf(out.rows, "t_shirt"), ["White", "Navy", "Red"]);
  assert.equal(out.dropped, 1);
  assert.deepEqual(out.unknown, []);
  assert.deepEqual(colorsOf(out.rows, "baseball_tee"), ["White/Black", "White/Navy", "White/Red"]);
  for (const row of out.rows) {
    for (const [slug, label] of Object.entries(row.metadata.productColors ?? {})) {
      assert.ok(paletteFor(SLUGS[slug]).some((c: { label: string }) => c.label === label), `${slug} "${label}"`);
    }
  }
});

test("the pasted name itself is matched per product, not the T-shirt's substitute", () => {
  const rows = syncRowsToImages([], images("1.png"));
  const out = pasteColorsAt(rows, at(0, "t_shirt"), "Forest Green").rows;
  assert.deepEqual(colorsOf(out, "t_shirt"), ["Kelly"]);
  assert.deepEqual(colorsOf(out, "kids"), ["Forest Green"]);
});

test("another product's column changes only itself, to a colour it sells", () => {
  const rows = syncRowsToImages([], images("1.png", "2.png"));
  const out = pasteColorsAt(rows, at(0, "hoodie"), "Maroon\nNavy\n").rows;
  assert.deepEqual(colorsOf(out, "hoodie"), ["Burgundy", "Navy"]);
  assert.deepEqual(colorsOf(out, "t_shirt"), ["Black", "Black"]);
});

test("one colour fills the selection; blanks and non-colours leave cells alone", () => {
  const rows = syncRowsToImages([], images("1.png", "2.png", "3.png"));
  const c = COLOR_COLUMNS.indexOf("t_shirt");
  assert.deepEqual(colorsOf(pasteColorsAt(rows, { r0: 0, r1: 2, c0: c, c1: c }, "Teal").rows, "t_shirt"), ["Teal", "Teal", "Teal"]);
  const out = pasteColorsAt(rows, at(0, "t_shirt"), "Funny Cat Shirt\n\nWhite\n");
  assert.deepEqual(colorsOf(out.rows, "t_shirt"), ["Black", "Black", "White"]);
  assert.deepEqual(out.unknown, ["Funny Cat Shirt"]);
  assert.ok(!isColorName("captured") && !isColorName("12"));
});

test("a combo on a product of solid colours uses its first colour", () => {
  assert.equal(matchProductColor("Black / White", "t_shirt"), "Black");
  assert.equal(matchProductColor("white / royal", "hats"), "White/Royal");
});

test("a block with headers goes to its columns, and a filename column to its designs", () => {
  const rows = syncRowsToImages([], images("1.png", "2.png"));
  const out = pasteColorsAt(rows, at(0, "t_shirt"), "filename\tt_shirt_color\tHoodie\n2.png\tWhite\tNavy\n1\tRed\tBlack\n9\tRed\tBlack\n");
  assert.deepEqual(colorsOf(out.rows, "t_shirt"), ["Red", "White"]);
  assert.deepEqual(colorsOf(out.rows, "hoodie"), ["Black", "Navy"]);
  assert.equal(out.dropped, 1);
  // A lone "color" header is skipped; the colours stay in the column pasted on.
  assert.deepEqual(colorsOf(pasteColorsAt(rows, at(0, "hoodie"), "Color\nNavy\nCreme\n").rows, "hoodie"), ["Navy", "Creme"]);
});

test("Colors sheet: copy/paste round-trips, Ctrl+D fills down, undo restores", () => {
  const rows = syncRowsToImages([], images("1.png", "2.png"));
  const a = pasteColorsAt(rows, at(0, "t_shirt"), "White\nRed\n").rows;
  const all = { r0: 0, r1: 1, c0: 0, c1: COLOR_COLUMNS.length - 1 };
  const copied = pasteColorsAt(rows, { r0: 0, r1: 0, c0: 0, c1: 0 }, colorsToTsv(a, all)).rows;
  assert.deepEqual(copied.map((r) => r.metadata.productColors), a.map((r) => r.metadata.productColors));
  const c = COLOR_COLUMNS.indexOf("t_shirt");
  assert.deepEqual(colorsOf(fillColorsDown(a, { r0: 0, r1: 1, c0: c, c1: c }), "t_shirt"), ["White", "White"]);
  assert.deepEqual(colorsOf(restoreColors(a, snapshotColors(rows)), "t_shirt"), ["Black", "Black"]);
});

// ── The listings table's own color column ───────────────────────────────────

const many = (n: number) => syncRowsToImages([], images(...Array.from({ length: n }, (_, i) => `${i + 1}.png`)));
const at2 = (r: number, col: string) => { const c = (SHEET_COLUMNS as readonly string[]).indexOf(col); return { r0: r, r1: r, c0: c, c1: c }; };
const { SHEET_COLUMNS } = await import("../apps/dashboard/lib/listingSheet.ts");

test("150 designs: titles, descriptions and colours pasted as columns all land, and the Colors sheet matches", () => {
  const n = 150;
  const names = ["White", "Navy", "Red", "Maroon", "Black"];
  const lines = (f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join("\r\n") + "\r\n";
  let rows = many(n);
  rows = pasteAt(rows, at2(0, "title"), lines((i) => `Title ${i + 1}`)).rows;
  rows = pasteAt(rows, at2(0, "description"), lines((i) => `"Desc ${i + 1}\nline two"`)).rows;
  const out = pasteAt(rows, at2(0, "color"), lines((i) => names[i % 5]));
  assert.deepEqual([out.dropped, out.unknown], [0, []]);
  out.rows.forEach((r, i) => {
    assert.equal(r.metadata.title, `Title ${i + 1}`);
    assert.equal(r.metadata.description, `Desc ${i + 1}\nline two`);
    assert.equal(r.metadata.productColors.t_shirt, names[i % 5]);
    assert.equal(r.metadata.productColors.hoodie, matchProductColor(names[i % 5], "hoodie"));
    assert.equal(cellsOf(r).color, names[i % 5]);
  });
});

test("a full table with headers goes by column name and filename, colours included", () => {
  const rows = many(3);
  const out = pasteAt(rows, at2(0, "title"), "Title\tFilename\tColor\tHoodie color\nThree\t3.png\tWhite\tNavy\nOne\t1\tRed\t\n");
  assert.deepEqual(out.rows.map((r) => r.metadata.title), ["One", "", "Three"]);
  assert.deepEqual(colorsOf(out.rows, "t_shirt"), ["Red", "Black", "White"]);
  assert.deepEqual(colorsOf(out.rows, "hoodie"), [matchProductColor("Red", "hoodie"), "Black", "Navy"]);
});

test("the color cell: non-colours and Delete change nothing, undo brings back every product's colour", () => {
  let rows = many(2);
  rows = pasteColorsAt(rows, at(0, "hoodie"), "Creme").rows;
  const snap = snapshotCells(rows);
  const bad = pasteAt(rows, at2(0, "color"), "Cute dog tee");
  assert.deepEqual(bad.unknown, ["Cute dog tee"]);
  assert.deepEqual(bad.rows[0].metadata.productColors, rows[0].metadata.productColors);
  assert.deepEqual(colorsOf(clearRange(rows, { r0: 0, r1: 1, c0: 6, c1: 6 }), "t_shirt"), ["Black", "Black"]);
  const edited = pasteAt(rows, at2(0, "color"), "White\nRed").rows;
  assert.deepEqual(restoreCells(edited, snap).map((r) => r.metadata.productColors), rows.map((r) => r.metadata.productColors));
});

test("color is never a blocking issue, and editing other cells keeps custom product colours", () => {
  let rows = many(1);
  assert.ok(sheetIssues(rows, new Set(["1"])).every((i) => i.col !== "color"));
  rows = pasteColorsAt(rows, at(0, "hoodie"), "Creme").rows;
  assert.equal(setCell(rows[0], "title", "T").metadata.productColors.hoodie, "Creme");
});

// ── Adding designs: several zips / drops add up, nothing is overwritten ─────
const { planAddedImages } = await import("../apps/dashboard/lib/listingSheet.ts");
const f = (name: string, size = 100) => ({ name, size });

test("a second drop adds its designs to the ones already there", () => {
  const existing = new Map([["1", { size: 100 }], ["2", { size: 100 }]]);
  const plan = planAddedImages(existing, [f("3.png"), f("4.png")]);
  assert.deepEqual(plan.map((p) => p.name), ["3.png", "4.png"]);
});

test("two zips with the same filenames keep every design, renamed", () => {
  // zip A already added 1.png and 2.png; zip B holds different 1.png / 2.png.
  const existing = new Map([["1", { size: 100 }], ["2", { size: 100 }]]);
  const plan = planAddedImages(existing, [f("1.png", 222), f("2.png", 333)]);
  assert.deepEqual(plan.map((p) => [p.name, p.stem]), [["1 (2).png", "1 (2)"], ["2 (2).png", "2 (2)"]]);
});

test("clashes inside ONE drop (two zips at once) are renamed too", () => {
  const plan = planAddedImages(new Map(), [f("1.png", 10), f("1.png", 20), f("1.png", 30)]);
  assert.deepEqual(plan.map((p) => p.name), ["1.png", "1 (2).png", "1 (3).png"]);
});

test("the exact same file dropped again is skipped, not duplicated", () => {
  const existing = new Map([["1", { size: 100 }]]);
  assert.deepEqual(planAddedImages(existing, [f("1.png", 100)]), []);
  assert.deepEqual(planAddedImages(existing, [f("1.PNG", 100)]), []);
});

test("renamed designs get their own table row", () => {
  const images = new Map([["1", { originalName: "1.png" }], ["1 (2)", { originalName: "1 (2).png" }]]);
  const rows = syncRowsToImages([], images);
  assert.deepEqual(rows.map((r) => cellsOf(r).filename), ["1", "1 (2)"]);
});
