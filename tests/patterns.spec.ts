import { expect, test, type Page } from "@playwright/test";
import { downloadPdf, fx, openInEditor, pageContent, trackErrors } from "./helpers";

/** The colour of the drawn page at a point in PDF units. */
const colorAt = (page: Page, x: number, y: number) => page.evaluate(([x, y]) => {
  const canvas = document.querySelector("[data-testid=page-canvas] canvas.pdf-canvas") as HTMLCanvasElement;
  const k = canvas.width / 595;
  return [...canvas.getContext("2d")!.getImageData(Math.round(x * k), Math.round((842 - y) * k), 1, 1).data.slice(0, 3)];
}, [x, y]);

async function expectColor(page: Page, what: string, x: number, y: number, want: number[]) {
  const got = await colorAt(page, x, y);
  expect(Math.max(...got.map((v, i) => Math.abs(v - want[i]))), `${what}: ${got} instead of ${want}`).toBeLessThan(26);
}

test("patterns and gradients are drawn, never as a black box", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page, fx("patterns.pdf"));
  const cases: [string, number, number, number[]][] = [
    ["tile, dark corner", 50, 795, [204, 0, 0]],
    ["tile, light part", 70, 780, [255, 204, 204]],
    ["gap between tiles", 85, 780, [255, 255, 255]],
    ["next tile", 100, 795, [204, 0, 0]],
    ["gradient start", 45, 545, [250, 0, 5]],
    ["gradient end", 275, 545, [5, 0, 250]],
    ["radial middle", 430, 545, [255, 255, 0]],
    ["outside a radial that doesn't extend", 320, 480, [255, 255, 255]],
    ["line painted with a gradient", 60, 440, [235, 0, 20]],
    ["letter painted with a gradient", 47, 382, [247, 0, 8]],
    ["missing pattern", 440, 380, [255, 255, 255]],
    ["see-through tile", 350, 300, [240, 178, 178]],
    ["spot colour", 70, 145, [128, 255, 255]],
    ["indexed colour", 150, 145, [255, 128, 0]],
    ["CMYK", 310, 145, [0, 255, 255]],
    ["even-odd ring", 365, 125, [0, 128, 0]],
    ["even-odd hole", 390, 145, [255, 255, 255]],
    ["pattern in a form", 445, 125, [0, 0, 153]],
    ["shading with a clip", 45, 60, [255, 255, 255]],
    ["shading", 220, 60, [0, 0, 255]],
  ];
  for (const [what, x, y, want] of cases) await expectColor(page, what, x, y, want);
  // Stripes that take the colour they're used with: only blue and white, and both.
  const stripes = await Promise.all(Array.from({ length: 30 }, (_, i) => colorAt(page, 320 + i * 7, 720)));
  expect(stripes.some((c) => c[0] < 20 && c[2] > 235)).toBe(true);
  expect(stripes.some((c) => c[0] > 235)).toBe(true);
  expect(stripes.every((c) => c[2] > 235)).toBe(true);
  expect(errors).toEqual([]);
});

test("text over a pattern is edited without touching the pattern", async ({ page }) => {
  await openInEditor(page, fx("patterns.pdf"));
  const canvas = (await page.locator("[data-testid=page-canvas] canvas.pdf-canvas").first().boundingBox())!;
  const k = canvas.width / 595;
  await page.mouse.click(canvas.x + 100 * k, canvas.y + (842 - 724) * k);
  await expect(page.getByLabel("Edit line")).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.type(" too");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Edit line")).toHaveCount(0);
  await expectColor(page, "tile by the text", 70, 780, [255, 204, 204]);
  await expectColor(page, "gap by the text", 85, 705, [255, 255, 255]);
  const { bytes } = await downloadPdf(page);
  expect(await pageContent(bytes, 0)).toMatch(/\/Pcol scn\s+40 650 240 150 re/);
});
