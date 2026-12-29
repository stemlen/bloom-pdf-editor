import { expect, test, type Page } from "@playwright/test";
import { createTypedSignature, downloadPdf, editLine, fx, openInEditor, pdfDoc, pdfPoint, pdfText, pickTool, trackErrors } from "./helpers";

test.beforeEach(async ({ page }) => {
  page.on("dialog", (d) => void d.accept());
});

async function deleteCard(page: Page, index: number) {
  const card = page.getByTestId("page-thumb").nth(index);
  await card.hover();
  await card.getByRole("button", { name: "Delete page" }).click();
  await page.getByTestId("confirm-dialog").getByRole("button", { name: "Delete page" }).click();
}

/** The first words of each page of the download. */
async function pageTexts(page: Page) {
  const { bytes } = await downloadPdf(page);
  return { count: (await pdfDoc(bytes)).getPageCount(), text: await pdfText(bytes) };
}

test("deleted pages wait in the recycle bin, also after a hard refresh, and go back to their places", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page);
  await pickTool(page, "text");
  await editLine(page, await pdfPoint(page, 120, 670), "Contact: kept@bloompdf.app");
  const thumbs = page.getByTestId("page-thumb");
  await deleteCard(page, 0);
  await expect(thumbs).toHaveCount(2);
  await deleteCard(page, 0);
  await expect(thumbs).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Recycle bin, 2 pages" })).toBeVisible();

  const gone = await pageTexts(page);
  expect(gone.count).toBe(1);
  expect(gone.text).not.toContain("kept@bloompdf.app");
  expect(gone.text).not.toContain("1,200.50");

  await page.waitForTimeout(1500);
  await page.reload();
  await expect(thumbs).toHaveCount(1);
  await page.getByRole("button", { name: "Recycle bin, 2 pages" }).click();
  const binned = page.getByTestId("binned-page");
  await expect(binned).toHaveCount(2);
  await expect(binned.first().getByRole("img")).toBeVisible();

  // The second page first: both still end up where they were.
  await binned.nth(1).getByRole("button", { name: /Put back/ }).click();
  await expect(binned).toHaveCount(1);
  await binned.first().getByRole("button", { name: "Put back as page 1" }).click();
  await expect(page.getByText("No deleted pages")).toBeVisible();
  await expect(page.getByTestId("page-indicator")).toHaveText("1 / 3");
  const back = await pageTexts(page);
  expect(back.count).toBe(3);
  const at = ["kept@bloompdf.app", "1,200.50", "Appendix"].map((t) => back.text.indexOf(t));
  expect(Math.min(...at)).toBeGreaterThan(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(errors).toEqual([]);
});

test("emptying the bin is final, also after a refresh", async ({ page }) => {
  await openInEditor(page);
  await deleteCard(page, 2);
  await page.getByRole("button", { name: "Recycle bin, 1 page" }).click();
  await page.getByRole("button", { name: "Empty", exact: true }).click();
  await page.getByRole("button", { name: "Empty bin" }).click();
  await expect(page.getByText("No deleted pages")).toBeVisible();
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.getByTestId("page-thumb")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Recycle bin", exact: true })).toBeVisible();
});

test("a signature stays with its page when pages are deleted and put back", async ({ page }) => {
  await openInEditor(page);
  await pickTool(page, "sign");
  await createTypedSignature(page);
  const card = page.getByTestId("options-panel").locator("[draggable=true]").first();
  await card.dragTo(page.getByTestId("page-canvas"), { targetPosition: { x: 400, y: 500 } });
  const sig = page.getByTestId("page-canvas").getByRole("img", { name: "Signature" });
  await expect(sig).toHaveCount(1);
  await deleteCard(page, 0);
  await expect(page.getByTestId("page-thumb")).toHaveCount(2);
  await expect(sig).toHaveCount(0);
  await page.getByRole("button", { name: "Recycle bin, 1 page" }).click();
  await page.getByRole("button", { name: "Put back as page 1" }).click();
  await expect(sig).toHaveCount(1);
});

test("Edit new PDF asks first, then opens the new file with a clean bin", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page);
  await page.getByRole("button", { name: "Edit new PDF" }).click();
  const dialog = page.getByTestId("new-pdf-dialog");
  await expect(dialog.getByText("Edit a new PDF?")).toBeVisible();
  await dialog.getByRole("button", { name: "Keep editing" }).click();
  await expect(dialog).toHaveCount(0);

  await deleteCard(page, 0);
  await page.getByRole("button", { name: "Edit new PDF" }).click();
  await expect(dialog.getByText("Leave your changes behind?")).toBeVisible();
  await expect(dialog).toContainText("The recycle bin (1 page) is emptied too.");

  // Downloading first settles it.
  const saved = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download my changes first" }).click();
  await saved;
  await expect(dialog.getByText("Edit a new PDF?")).toBeVisible();

  await dialog.getByTestId("new-pdf-input").setInputFiles(fx("small.png"));
  await expect(dialog.getByRole("alert")).toContainText("isn't a PDF");
  await dialog.getByTestId("new-pdf-input").setInputFiles(fx("form.pdf"));
  await expect(page.locator("header").getByText("form.pdf")).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("[data-testid=page-canvas] canvas.pdf-canvas")).toBeVisible();
  await expect(page.getByRole("button", { name: "Recycle bin", exact: true })).toBeVisible();
  await expect(page.getByTestId("unsaved-badge")).toHaveCount(0);
  expect(errors).toEqual([]);
});
