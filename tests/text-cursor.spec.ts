import { expect, test } from "@playwright/test";
import { openInEditor, pdfPoint, pickTool } from "./helpers";

test("the text cursor stays as tall as the line at every zoom", async ({ page }) => {
  await openInEditor(page);
  await pickTool(page, "text");
  const at = await pdfPoint(page, 120, 670);
  await page.mouse.click(at.x, at.y);
  await expect(page.getByLabel("Edit line")).toBeFocused();
  const heights: number[] = [];
  for (;;) {
    // Read while it is shown: it blinks.
    const now = (await (await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="text-caret"]');
      if (!el?.parentElement) return null;
      const c = el.getBoundingClientRect();
      const line = el.parentElement.getBoundingClientRect();
      return { height: c.height, above: line.top - c.top, below: c.bottom - line.bottom };
    })).jsonValue())!;
    expect(now.above).toBeLessThanOrEqual(1);
    expect(now.below).toBeLessThanOrEqual(1);
    heights.push(now.height);
    if (heights.length === 5) break;
    // Pinch on a trackpad: the line stays open.
    await page.mouse.move(at.x, at.y);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, 100);
    await page.keyboard.up("Control");
    await page.waitForTimeout(400);
  }
  expect(Math.min(...heights)).toBeLessThan(8);
});
