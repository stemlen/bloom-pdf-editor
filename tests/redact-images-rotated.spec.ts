import { expect, test, type Page } from "@playwright/test";
import { annotCount, download, downloadPdf, fx, openInEditor, openWithPdfJs, pageImages, pdfDoc, pdfPoint, pdfText, pickTool, trackErrors } from "./helpers";

/** Colour of the page as shown, at a point in PDF units. */
async function shown(page: Page, x: number, y: number, size: { width: number; height: number }) {
  return page.getByTestId("page-canvas").evaluate((el, [fx, fy]) => {
    const canvas = el.querySelector("canvas:not(.z-10)") as HTMLCanvasElement;
    return [...canvas.getContext("2d")!.getImageData(Math.round(canvas.width * fx), Math.round(canvas.height * fy), 1, 1).data.slice(0, 3)];
  }, [x / size.width, 1 - y / size.height]);
}
const SHEET = { width: 640, height: 640 };

test("every kind of image is shown, and stays after a line of text is edited", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page, fx("images.pdf"));
  // The red disc of the drawing, in the colour versions; its black twin in the fax versions.
  const disc = (col: number, row: number) => shown(page, 20 + col * 122 + 27, 520 - row * 118 + 8 + 27, SHEET);
  await expect.poll(async () => (await disc(0, 0))[0]).toBeGreaterThan(200);
  for (const [col, row] of [[0, 0], [4, 0], [0, 1], [1, 1], [4, 1], [2, 2]]) {
    const [r, g, b] = await disc(col, row);
    expect(r, `image ${col},${row}`).toBeGreaterThan(190);
    expect(g + b).toBeLessThan(130);
  }
  for (const [col, row] of [[1, 0], [4, 2], [0, 3]]) expect(Math.max(...(await disc(col, row))), `image ${col},${row}`).toBeLessThan(40);

  const at = await pdfPoint(page, 60, 16, 640);
  await page.mouse.click(at.x, at.y);
  await page.getByLabel("Edit line").press("End");
  await page.keyboard.type(" (checked)");
  await page.keyboard.press("Enter");
  const { bytes } = await downloadPdf(page);
  expect((await openWithPdfJs(bytes)).text).toContain("under the pictures (checked)");
  // Four of them were written inside the page's drawing instructions.
  expect((await pageImages(bytes)).filter(({ name }) => name.startsWith("/Inline"))).toHaveLength(4);
  expect(errors).toEqual([]);
});

test("a box dragged over a picture removes its pixels; undo brings them back", async ({ page }) => {
  await openInEditor(page, fx("images.pdf"));
  await pickTool(page, "redact");
  const drag = async (x0: number, y0: number, x1: number, y1: number) => {
    const a = await pdfPoint(page, x0, y0, 640);
    const b = await pdfPoint(page, x1, y1, 640);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 3 });
    await page.mouse.move(b.x, b.y);
    await page.mouse.up();
  };
  await drag(16, 604, 134, 524);
  await expect(page.getByText("1 area marked")).toBeVisible();
  // A click on a mark takes it off again.
  const mark = await pdfPoint(page, 75, 560, 640);
  await page.mouse.click(mark.x, mark.y);
  await expect(page.getByText("Nothing marked yet")).toBeVisible();
  await drag(16, 604, 134, 524);

  // Downloading with a mark waiting asks, and then removes what is under it.
  const { bytes } = await download(page, {
    click: async () => {
      await page.getByTitle(/^Download original/).click();
      await page.getByRole("button", { name: "Remove for good" }).click();
    },
  });
  // Image 0 is also drawn, faded, further down the page: that one stays.
  const before = (await pageImages(bytes)).length;
  expect(before).toBe(25);
  await expect.poll(() => shown(page, 47, 555, SHEET)).toEqual([0, 0, 0]);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await shown(page, 47, 555, SHEET))[0]).toBeGreaterThan(190);
});

test("part of a line can be redacted and the rest stays", async ({ page }) => {
  await openInEditor(page, fx("images.pdf"));
  await pickTool(page, "redact");
  const a = await pdfPoint(page, 18, 28, 640);
  const b = await pdfPoint(page, 73, 8, 640);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
  await page.getByRole("button", { name: "Remove marked content" }).click();
  await page.getByRole("button", { name: "Remove for good" }).click();
  await expect(page.getByText("Nothing marked yet")).toBeVisible();
  const { text } = await openWithPdfJs((await downloadPdf(page)).bytes);
  expect(text).toContain("a line under the pictures");
  expect(text).not.toContain("Edit me");
});

test("text on a turned page is edited by clicking it, like on any page", async ({ page }) => {
  await openInEditor(page, fx("rotated-table.pdf"));
  const at = await pdfPoint(page, 120, 546, 612);
  await page.mouse.click(at.x, at.y);
  const line = page.getByLabel("Edit line");
  await expect(line).toHaveValue("Production schedule");
  await line.press("End");
  await page.keyboard.type(" 2026");
  await page.keyboard.press("Enter");
  const { bytes } = await downloadPdf(page);
  expect(await pdfText(bytes)).toContain("Production schedule 2026");
  const [saved] = (await pdfDoc(bytes)).getPages();
  expect([saved.getWidth(), saved.getHeight(), saved.getRotation().angle]).toEqual([792, 612, 0]);
});

test("a smaller PDF keeps the edits, even when compressing can't shrink it", async ({ page }) => {
  await openInEditor(page, fx("rotated-table.pdf"));
  const at = await pdfPoint(page, 120, 546, 612);
  await page.mouse.click(at.x, at.y);
  await page.getByLabel("Edit line").press("End");
  await page.keyboard.type(" for the whole of next year");
  await page.keyboard.press("Enter");
  await page.getByTitle("Download options").click();
  await page.getByRole("menuitem", { name: /^Smaller PDF/ }).click();
  const { bytes } = await download(page, page.getByRole("menuitem", { name: /^As small as possible/ }));
  expect(await pdfText(bytes)).toContain("schedule for the whole of next year");
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("a finger draws on the page", async ({ page }) => {
    await openInEditor(page);
    await pickTool(page, "draw");
    await page.locator(".mobile-backdrop").click({ position: { x: 20, y: 80 } });
    await expect(page.getByTestId("options-panel")).toHaveCount(0);
    const box = (await page.getByTestId("page-canvas").boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: string, x?: number, y?: number) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints: x === undefined ? [] : [{ x, y: y! }] });
    const [x, y] = [box.x + box.width * 0.3, box.y + 60];
    await touch("touchStart", x, y);
    for (let i = 1; i <= 8; i++) await touch("touchMove", x + i * 10, y + i * 5);
    await touch("touchEnd");
    const { bytes } = await downloadPdf(page);
    expect(await annotCount(bytes, "Ink")).toBe(1);
  });
});
