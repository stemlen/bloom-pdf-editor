import { expect, test } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { readFileSync, writeFileSync } from "node:fs";
import { downloadPdf, fx, openInEditor, pageImages, pdfPoint, pdfText, pickTool, trackErrors } from "./helpers";

test("a click on an empty spot starts new text there", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page);
  const at = await pdfPoint(page, 330, 90);
  await page.mouse.click(at.x, at.y);
  const box = page.getByTestId("text-box-input");
  await expect(box).toBeFocused();
  await page.keyboard.type("Checked by Asha");
  const { bytes } = await downloadPdf(page);
  const text = await pdfText(bytes);
  expect(text).toContain("Checked by Asha");
  expect(text).toContain("Quarterly Garden Report");
  expect(errors).toEqual([]);
});

test("clicking an empty spot without typing leaves the file unchanged", async ({ page }) => {
  await openInEditor(page);
  const at = await pdfPoint(page, 330, 90);
  await page.mouse.click(at.x, at.y);
  await expect(page.getByTestId("text-box-input")).toBeFocused();
  await page.keyboard.press("Escape");
  const { bytes } = await downloadPdf(page);
  expect(Buffer.from(bytes).equals(readFileSync(fx("sample.pdf")))).toBe(true);
});

test("a saved signature is placed with one click", async ({ page }) => {
  await openInEditor(page);
  await pickTool(page, "sign");
  await page.getByRole("button", { name: "Create signature" }).click();
  const dialog = page.getByRole("dialog", { name: "Create signature" });
  await dialog.getByRole("tab", { name: "Type" }).or(dialog.getByRole("button", { name: "Type", exact: true })).first().click();
  await dialog.getByPlaceholder("Type your name").fill("Asha Gardener");
  await dialog.getByRole("button", { name: "Save to library" }).click();
  const at = await pdfPoint(page, 330, 90);
  await page.mouse.click(at.x, at.y);
  const placed = page.getByTestId("page-canvas").getByRole("img", { name: "Signature" });
  await expect(placed).toHaveCount(1);
  const box = (await placed.boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - at.x)).toBeLessThan(4);
  expect(Math.abs(box.y + box.height / 2 - at.y)).toBeLessThan(4);
  expect(await pageImages((await downloadPdf(page)).bytes, 0)).toHaveLength(2);
});

test("a scanned page offers to read its text", async ({ page }) => {
  const doc = await PDFDocument.create();
  const image = await doc.embedPng(readFileSync(fx("small.png")));
  doc.addPage([400, 500]).drawImage(image, { x: 0, y: 0, width: 400, height: 500 });
  const file = test.info().outputPath("scan.pdf");
  writeFileSync(file, await doc.save());
  await openInEditor(page, file);
  const hint = page.getByTestId("scan-hint");
  await expect(hint).toContainText("This page is a picture");
  await hint.getByRole("button", { name: "Hide this tip" }).click();
  await expect(hint).toHaveCount(0);
});

test("the sample link on the home page opens a document", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Try it with a sample" }).click();
  await page.waitForURL("**/editor");
  await expect(page.locator("[data-testid=page-canvas] canvas").first()).toBeVisible();
});
