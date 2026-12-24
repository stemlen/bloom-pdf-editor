import { expect, test, type Page } from "@playwright/test";
import { downloadPdf, openInEditor, pdfText, pickTool, trackErrors } from "./helpers";

const slot = (page: Page, n: number) => page.locator(`[data-page-slot="${n - 1}"]`);
const live = (page: Page, n: number) => expect(page.getByTestId("page-canvas")).toHaveAttribute("data-page", String(n));
/** Marks every page picture, to see later whether it was drawn again. */
const mark = (page: Page) => page.evaluate(() => document.querySelectorAll("canvas.pdf-canvas").forEach((c, i) => c.setAttribute("data-mark", String(i))));
const marked = (page: Page) => page.locator("canvas.pdf-canvas[data-mark]").count();

test("all pages are drawn when the file opens, and scrolling draws nothing again", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page);
  await expect(page.locator("canvas.pdf-canvas")).toHaveCount(3);
  await mark(page);
  await page.mouse.move(640, 450);
  for (const n of [2, 3]) {
    for (let i = 0; i < 9; i++) await page.mouse.wheel(0, 100);
    await live(page, n);
  }
  await expect(page.getByText("Rendering")).toHaveCount(0);
  for (let i = 0; i < 25; i++) await page.mouse.wheel(0, -100);
  await live(page, 1);
  await page.waitForTimeout(300);
  expect(await marked(page)).toBe(3);
  await expect(page.locator("canvas.pdf-canvas")).toHaveCount(3);
  expect(errors).toEqual([]);
});

test("a click on the next page edits it without moving the view", async ({ page }) => {
  await openInEditor(page);
  await expect(page.locator("canvas.pdf-canvas")).toHaveCount(3);
  await page.mouse.move(640, 450);
  await page.mouse.wheel(0, 380);
  await page.waitForTimeout(200);
  await live(page, 1);
  const before = (await slot(page, 2).boundingBox())!;
  // "Sales by Region"
  await page.mouse.click(before.x + 90, before.y + 66);
  await live(page, 2);
  await expect(page.getByLabel("Edit line")).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.type(" now");
  expect((await slot(page, 2).boundingBox())!.y).toBeCloseTo(before.y, 0);
  expect(await pdfText((await downloadPdf(page)).bytes)).toContain("Sales by Region now");
});

test("page buttons, thumbnails and zoom keep the right page in view", async ({ page }) => {
  await openInEditor(page);
  await page.getByRole("button", { name: "Next page" }).click();
  await live(page, 2);
  await expect.poll(async () => Math.round((await slot(page, 2).boundingBox())!.y)).toBeLessThan(200);
  const middle = async () => { const b = (await slot(page, 2).boundingBox())!; return (450 - b.y) / b.height; };
  const was = await middle();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect.poll(async () => (await slot(page, 2).boundingBox())!.width).toBeGreaterThan(700);
  expect(Math.abs((await middle()) - was)).toBeLessThan(0.05);
  await live(page, 2);
  await page.getByRole("button", { name: "Previous page" }).click();
  await live(page, 1);
  await pickTool(page, "draw");
});

test("a change on one page does not draw the others again", async ({ page }) => {
  await openInEditor(page);
  await expect(page.locator("canvas.pdf-canvas")).toHaveCount(3);
  await mark(page);
  await pickTool(page, "draw");
  await page.getByTitle("Ellipse", { exact: true }).click();
  const paper = (await page.getByTestId("page-canvas").boundingBox())!;
  await page.mouse.move(paper.x + 300, paper.y + 400);
  await page.mouse.down();
  await page.mouse.move(paper.x + 400, paper.y + 480, { steps: 4 });
  await page.mouse.up();
  await page.getByRole("button", { name: "Next page" }).click();
  await live(page, 2);
  await expect.poll(() => marked(page)).toBe(2);
  await page.getByRole("button", { name: "Next page" }).click();
  await live(page, 3);
  await page.waitForTimeout(500);
  expect(await marked(page)).toBe(2);
  await expect(page.locator("canvas.pdf-canvas")).toHaveCount(3);
});
