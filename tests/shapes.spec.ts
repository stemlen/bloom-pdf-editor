import { expect, test, type Page } from "@playwright/test";
import { PDFArray, PDFDict, PDFName, PDFNumber } from "pdf-lib";
import { downloadPdf, openInEditor, pdfDoc, pdfPoint, pickTool, trackErrors } from "./helpers";

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

/** Drawings of page 1: type, rectangle, line thickness, colour. */
async function drawings(page: Page) {
  const doc = await pdfDoc((await downloadPdf(page)).bytes);
  const annots = doc.getPage(0).node.lookupMaybe(PDFName.of("Annots"), PDFArray);
  const numbers = (a?: PDFArray) => a?.asArray().map((n) => Math.round((n as PDFNumber).asNumber() * 10) / 10) ?? [];
  return (annots?.asArray() ?? []).map((r) => {
    const d = doc.context.lookup(r, PDFDict);
    return {
      type: String(d.get(PDFName.of("Subtype"))), rect: numbers(d.lookupMaybe(PDFName.of("Rect"), PDFArray)),
      width: d.lookup(PDFName.of("BS"), PDFDict).lookup(PDFName.of("W"), PDFNumber).asNumber(), color: numbers(d.lookupMaybe(PDFName.of("C"), PDFArray)),
    };
  });
}

async function drawEllipse(page: Page) {
  await pickTool(page, "draw");
  await page.getByTitle("Ellipse", { exact: true }).click();
  await drag(page, await pdfPoint(page, 300, 700), await pdfPoint(page, 400, 620));
}
const frame = (page: Page) => page.getByTestId("shape-frame");
const near = (got: number[], want: number[]) => got.forEach((v, i) => expect(Math.abs(v - want[i]), `${got} / ${want}`).toBeLessThan(2.5));

test("a shape can be resized, moved and deleted right after it is drawn", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page);
  await drawEllipse(page);
  await expect(frame(page)).toBeVisible();

  await drag(page, await pdfPoint(page, 404, 616), await pdfPoint(page, 454, 566));
  near((await drawings(page))[0].rect, [300, 570, 450, 700]);

  // Now it is written into the page: pick it by its line, and by its inside.
  await pickTool(page, "select");
  const line = await pdfPoint(page, 300.5, 635);
  await page.mouse.click(line.x, line.y);
  await expect(frame(page)).toBeVisible();
  await drag(page, await pdfPoint(page, 375, 600), await pdfPoint(page, 335, 560));
  near((await drawings(page))[0].rect, [260, 530, 410, 660]);

  await page.keyboard.press("Escape");
  await expect(frame(page)).toHaveCount(0);
  const inside = await pdfPoint(page, 300, 630);
  await page.mouse.click(inside.x, inside.y);
  await page.getByRole("button", { name: "Thicker" }).click();
  await page.keyboard.press("ArrowRight");
  const [thick] = await drawings(page);
  expect(thick.width).toBe(3);
  near(thick.rect, [261, 530, 411, 660]);

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(async () => (await drawings(page))[0].rect[0]).toBeLessThan(260.9);

  await page.mouse.click(inside.x, inside.y);
  await page.getByRole("button", { name: "Delete drawing" }).click();
  await expect(frame(page)).toHaveCount(0);
  expect(await drawings(page)).toEqual([]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(async () => (await drawings(page)).length).toBe(1);
  expect(errors).toEqual([]);
});

test("an arrow is changed by its ends, and the text tool can pick a shape by its line", async ({ page }) => {
  await openInEditor(page);
  await pickTool(page, "draw");
  await page.getByTitle("Arrow", { exact: true }).click();
  await drag(page, await pdfPoint(page, 300, 640), await pdfPoint(page, 400, 640));
  await drag(page, await pdfPoint(page, 400, 640), await pdfPoint(page, 450, 600));
  await downloadPdf(page);
  await pickTool(page, "text");
  const on = await pdfPoint(page, 375, 620);
  await page.mouse.click(on.x, on.y);
  await expect(page.getByTestId("shape-handle-end")).toBeVisible();
  const end = (await page.getByTestId("shape-handle-end").boundingBox())!;
  const want = await pdfPoint(page, 450, 600);
  expect(Math.hypot(end.x + end.width / 2 - want.x, end.y + end.height / 2 - want.y)).toBeLessThan(4);
});

test("a drawing keeps its place when the page is zoomed before it is saved", async ({ page }) => {
  await openInEditor(page);
  await drawEllipse(page);
  await page.getByRole("button", { name: "Zoom in" }).click();
  near((await drawings(page))[0].rect, [300, 620, 400, 700]);
});
