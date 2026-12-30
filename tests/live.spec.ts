import { expect, test, type Page } from "@playwright/test";
import { annotCount, downloadPdf, editLine, openInEditor, pdfPoint, pdfText, pickTool, trackErrors } from "./helpers";

test.beforeEach(async ({ page }) => {
  page.on("dialog", (d) => d.accept());
});

const undo = (page: Page) => page.keyboard.press("ControlOrMeta+z");
const thumb = (page: Page, i: number) => page.getByTestId("page-thumb").nth(i);

async function stroke(page: Page, y: number, letGo = true) {
  const a = await pdfPoint(page, 80, y);
  const b = await pdfPoint(page, 300, y - 30);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 12 });
  if (letGo) await page.mouse.up();
}

/** Reddish pixels in a page's small picture itself, without what lies on top. */
const redIn = (page: Page, i: number) => thumb(page, i).locator("img").evaluate(async (img: HTMLImageElement) => {
  await img.decode();
  const c = document.createElement("canvas");
  [c.width, c.height] = [img.naturalWidth, img.naturalHeight];
  const ctx = c.getContext("2d")!;
  ctx.drawImage(img, 0, 0);
  const { data } = ctx.getImageData(0, 0, c.width, c.height);
  let n = 0;
  for (let p = 0; p < data.length; p += 4) if (data[p] - data[p + 1] > 35 && data[p] - data[p + 2] > 35) n++;
  return n;
});

test("a drawing shows in the page's thumbnail while it is drawn, and never drops out", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page);
  await expect(thumb(page, 1)).toBeVisible();
  const clean = await redIn(page, 0);
  await pickTool(page, "draw");
  await stroke(page, 640, false);
  expect((await thumb(page, 0).getByTestId("live-ink").getAttribute("d"))!.length).toBeGreaterThan(20);

  // From here on, look at every frame: something of the drawing must always be there.
  await page.evaluate(() => {
    const card = document.querySelector('[data-testid="page-thumb"]')!;
    const first = card.querySelector("img")!.src;
    const w = window as unknown as { gaps: number; frames: number; done: boolean };
    Object.assign(w, { gaps: 0, frames: 0, done: false });
    const look = () => {
      const inked = [...card.querySelectorAll('[data-testid="page-ink"] path')].some((p) => (p.getAttribute("d") ?? "").length > 20);
      const img = card.querySelector("img")!;
      w.frames++;
      if (!inked && (img.src === first || !img.complete)) w.gaps++;
      if (!w.done) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await page.mouse.up();
  await expect(thumb(page, 0).locator('[data-testid="page-ink"] path')).toHaveCount(2); // the stroke, and the empty live one
  // Going to another page writes the drawing into the first.
  await thumb(page, 1).click();
  await expect.poll(() => redIn(page, 0)).toBeGreaterThan(clean + 30);
  await expect(thumb(page, 0).getByTestId("page-ink")).toHaveCount(0);
  const seen = await page.evaluate(() => { const w = window as unknown as { gaps: number; frames: number; done: boolean }; w.done = true; return { gaps: w.gaps, frames: w.frames }; });
  expect(seen.frames).toBeGreaterThan(5);
  expect(seen.gaps).toBe(0);
  expect(errors).toEqual([]);
});

test("erasing a drawing that is part of the page clears it from the thumbnail", async ({ page }) => {
  await openInEditor(page);
  const clean = await redIn(page, 0);
  await pickTool(page, "draw");
  await stroke(page, 640);
  await thumb(page, 1).click();
  await expect.poll(() => redIn(page, 0)).toBeGreaterThan(clean + 30);
  await thumb(page, 0).click();
  await expect(page.getByTestId("page-indicator")).toHaveText("1 / 3");
  await pickTool(page, "erase");
  await stroke(page, 640);
  await expect.poll(() => redIn(page, 0)).toBeLessThan(clean + 10);
});

test("undo and redo still work after a refresh", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page);
  await pickTool(page, "draw");
  await stroke(page, 640);
  await stroke(page, 560);
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.getByTestId("page-canvas")).toBeVisible();
  const strokes = thumb(page, 0).locator('[data-testid="page-ink"] path:not([data-testid])');
  await expect(strokes).toHaveCount(2);
  await undo(page);
  await expect(strokes).toHaveCount(1);
  await undo(page);
  await expect(strokes).toHaveCount(0);

  // And again with one step undone.
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(strokes).toHaveCount(1);
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.getByTestId("page-canvas")).toBeVisible();
  await expect(strokes).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(strokes).toHaveCount(2);
  const { bytes } = await downloadPdf(page);
  expect(await annotCount(bytes, "Ink")).toBe(2);
  expect(errors).toEqual([]);
});

test("a changed line of text can be undone after a refresh", async ({ page }) => {
  await openInEditor(page);
  const contact = { x: 120, y: 670 };
  const before = await pdfText((await downloadPdf(page)).bytes);
  await editLine(page, await pdfPoint(page, contact.x, contact.y), "Something else altogether");
  await page.waitForTimeout(1800);
  await page.reload();
  await expect(page.getByTestId("page-canvas")).toBeVisible();
  expect(await pdfText((await downloadPdf(page)).bytes)).toContain("Something else altogether");
  await undo(page);
  await expect.poll(async () => pdfText((await downloadPdf(page)).bytes)).toBe(before);
});

test("the eraser on the page grows with its size", async ({ page }) => {
  await openInEditor(page);
  await pickTool(page, "erase");
  const width = async () => {
    const cursor = await page.getByTestId("page-canvas").locator("canvas").last().evaluate((e) => getComputedStyle(e).cursor);
    return Number(/width(?:%3D|=)(?:%22|\\?")(\d+)/.exec(cursor)?.[1] ?? 0);
  };
  const size = page.getByTestId("options-panel").locator('input[type="range"]');
  const seen: number[] = [];
  for (const v of ["10", "25", "50"]) { await size.fill(v); seen.push(await width()); }
  expect(seen[0]).toBeGreaterThan(15);
  expect(seen[1]).toBeGreaterThan(seen[0]);
  expect(seen[2]).toBeGreaterThan(50);
});
