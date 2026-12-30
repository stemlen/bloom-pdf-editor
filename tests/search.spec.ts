import { expect, test } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { writeFileSync } from "node:fs";
import { downloadPdf, fx, openInEditor, openWithPdfJs, pdfText, trackErrors } from "./helpers";

test("find text across pages, replace one match, then replace all", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page);
  await page.keyboard.press("ControlOrMeta+f");
  const find = page.getByPlaceholder("Search text in PDF…");
  await expect(find).toBeFocused();
  await find.fill("the");
  const count = page.getByTestId("match-count");
  await expect(count).toHaveText(/^1\/\d+$/);
  const total = Number((await count.innerText()).split("/")[1]);
  expect(total).toBeGreaterThan(3);

  await find.fill("Report");
  await expect(count).toHaveText("1/1");
  await find.fill("page");
  // "page layout" (p1), then "third page" and "page tools" (p3)
  await expect(count).toHaveText("1/3");
  await page.getByTitle("Next Match (Enter)").click();
  await expect(count).toHaveText("2/3");
  await expect(page.getByTestId("page-indicator")).toHaveText("3 / 3");

  // Replace only the current match.
  await page.getByPlaceholder("Replace with…").fill("sheet");
  await page.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(count).toHaveText(/^\d\/2$/);

  await find.fill("Bloom");
  await page.getByPlaceholder("Replace with…").fill("Blossom");
  await page.getByRole("button", { name: "Replace All" }).click();
  await expect(count).toHaveText("No matches");
  await expect(page.getByTestId("unsaved-badge")).toBeVisible();

  const { bytes } = await downloadPdf(page);
  const txt = await pdfText(bytes);
  expect(txt).toContain("third sheet gives page tools");
  expect(txt).toContain("page layout");
  expect(txt).toContain("Blossom is a privacy-first");
  expect(txt).not.toMatch(/\bBloom\b/);
  expect(errors).toEqual([]);
});

test("finds words drawn as several text runs (Hindi and Latin) and borrows letters the fonts lack", async ({ page }) => {
  const errors = trackErrors(page);
  // "M"+"eeting" and "नोट"+"्स" are separate text runs in this file.
  await openInEditor(page, fx("hindi-mixed-en.pdf"));
  await page.keyboard.press("ControlOrMeta+f");
  const find = page.getByPlaceholder("Search text in PDF…");
  const replace = page.getByPlaceholder("Replace with…");
  const count = page.getByTestId("match-count");
  await find.fill("नोट्स");
  await expect(count).toHaveText("1/1");
  await find.fill("Meeting");
  await expect(count).toHaveText("1/1");
  await replace.fill("Session");
  await page.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(count).toHaveText("No matches");

  // Devanagari the embedded fonts have glyphs for is written...
  await find.fill("बजट");
  await replace.fill("भारत");
  await page.getByRole("button", { name: "Replace All" }).click();
  await expect(count).toHaveText("No matches");

  // ...letters they lack come from a bundled font...
  await find.fill("भारत");
  await expect(count).toHaveText("1/5");
  await replace.fill("हिंदुस्तान");
  await page.getByRole("button", { name: "Replace All" }).click();
  await expect(count).toHaveText("No matches");
  await find.fill("हिंदुस्तान");
  await expect(count).toHaveText("1/5");

  // ...and letters no font here has are refused with a message, not written as "?".
  await replace.fill("日本");
  await page.getByRole("button", { name: "Replace All" }).click();
  await expect(page.getByText(/Can't replace with "日本"/)).toBeVisible();
  await expect(count).toHaveText("1/5");

  const { bytes } = await downloadPdf(page);
  const { text: txt } = await openWithPdfJs(bytes);
  // The "S" and the rest can come from different fonts of the file, which this reader sets apart.
  expect(txt.replace(/\s/g, "")).toContain("SessionNotes");
  expect(txt).not.toContain("बजट");
  expect(txt).not.toContain("?");
  expect(errors).toEqual([]);
});

test("search highlights turn with a rotated page", async ({ page }) => {
  await openInEditor(page);
  const thumbs = page.getByTestId("page-thumb");
  await thumbs.nth(0).hover();
  await page.getByRole("button", { name: "Rotate page 1" }).click();
  const canvas = page.getByTestId("page-canvas");
  // Landscape once turned.
  await expect.poll(async () => { const b = (await canvas.boundingBox())!; return b.width > b.height; }).toBe(true);

  await page.keyboard.press("ControlOrMeta+f");
  await page.getByPlaceholder("Search text in PDF…").fill("Quarterly Garden Report");
  await expect(page.getByTestId("match-count")).toHaveText("1/1");
  const hl = (await page.getByTestId("search-highlight").boundingBox())!;
  const c = (await canvas.boundingBox())!;
  // The title runs along the top of the unrotated page; turned 90° clockwise it reads
  // top-to-bottom near the right edge, so its highlight is tall, narrow and on the right.
  expect(hl.height).toBeGreaterThan(hl.width * 3);
  expect(hl.x - c.x).toBeGreaterThan(c.width * 0.75);
  expect(hl.y - c.y).toBeLessThan(c.height * 0.5);
});

test("match case toggle", async ({ page }) => {
  await openInEditor(page);
  await page.getByRole("button", { name: "Toggle Find & Replace" }).click();
  const find = page.getByPlaceholder("Search text in PDF…");
  await find.fill("bloom");
  const count = page.getByTestId("match-count");
  await expect(count).toHaveText(/^1\/[2-9]$/);
  await page.getByTitle("Match Case (Inactive)").click();
  await expect(count).toHaveText(/^1\/1$/); // only "hello@bloompdf.app"
});

test("OCR adds a searchable text layer", async ({ page }) => {
  test.setTimeout(180_000);
  await openInEditor(page);
  await page.getByRole("button", { name: "Toggle Find & Replace" }).click();
  const find = page.getByPlaceholder("Search text in PDF…");
  await find.fill("Garden");
  await expect(page.getByTestId("match-count")).toHaveText("1/1");
  const ocrLog = page.waitForEvent("console", { predicate: (m) => /\[OCR\] Inserted/.test(m.text()), timeout: 150_000 });
  await page.getByTestId("search-ocr-button").click();
  await ocrLog;
  await expect(page.getByTestId("unsaved-badge")).toBeVisible();
  // The recognised words are now a second, invisible text layer.
  await find.fill("");
  await find.fill("Garden");
  await expect(page.getByTestId("match-count")).toHaveText(/^1\/[2-9]$/);
});

test("a scanned page in Hindi and English becomes searchable, without contacting another server", async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  const elsewhere: string[] = [];
  page.on("request", (r) => { if (/^https?:/.test(r.url()) && !r.url().startsWith(baseURL!)) elsewhere.push(r.url()); });
  await page.goto("/");
  const picture = await page.evaluate(async () => {
    await document.fonts.load('64px "Bloom Devanagari"', "नमस्ते");
    const canvas = document.createElement("canvas");
    canvas.width = 1240; canvas.height = 1754;
    const c = canvas.getContext("2d")!;
    c.fillStyle = "#fff"; c.fillRect(0, 0, 1240, 1754);
    c.fillStyle = "#111";
    c.font = '64px "Bloom Devanagari"'; c.fillText("नमस्ते भारत", 150, 300);
    c.font = "56px Arial, sans-serif"; c.fillText("Garden Report 2026", 150, 480);
    return canvas.toDataURL("image/png");
  });
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]).drawImage(await doc.embedPng(picture), { x: 0, y: 0, width: 595, height: 842 });
  const file = test.info().outputPath("scan.pdf");
  writeFileSync(file, await doc.save());

  await openInEditor(page, file);
  await page.getByTestId("scan-hint").getByRole("button", { name: "Read text" }).click();
  await expect(page.getByTestId("page-canvas")).toHaveAttribute("data-text-lines", /^[1-9]/, { timeout: 150_000 });
  await expect(page.getByTestId("scan-hint")).toHaveCount(0);
  const { text } = await openWithPdfJs((await downloadPdf(page)).bytes);
  expect(text.replace(/\s+/g, " ")).toContain("Garden Report 2026");
  // pdf.js guesses spaces around Hindi vowel signs.
  expect(text.replace(/\s+/g, "")).toContain("नमस्तेभारत");
  expect(elsewhere).toEqual([]);
});
