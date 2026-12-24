import { expect, test } from "@playwright/test";
import { downloadPdf, fx, openInEditor, pdfPoint, pdfText, pickTool } from "./helpers";

/** Clicks the first line of text and appends to it, leaving the field open. */
async function typeIntoFirstLine(page: import("@playwright/test").Page, extra: string) {
  await pickTool(page, "text");
  const field = page.getByLabel("Edit line");
  const at = await pdfPoint(page, 80, 741);
  await page.mouse.click(at.x, at.y);
  await expect(field).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.type(extra);
}

test("downloading while still typing includes the words just typed", async ({ page }) => {
  await openInEditor(page, fx("sample.pdf"));
  await typeIntoFirstLine(page, " Zebra");
  const { bytes } = await downloadPdf(page);
  expect(await pdfText(bytes)).toContain("Zebra");
});

test("undo while still typing removes the edit for good", async ({ page }) => {
  await openInEditor(page, fx("sample.pdf"));
  await typeIntoFirstLine(page, " Zebra");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByLabel("Edit line")).toHaveCount(0);
  await page.waitForTimeout(400);
  const { bytes } = await downloadPdf(page);
  expect(await pdfText(bytes)).not.toContain("Zebra");
});
