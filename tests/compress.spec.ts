import { expect, test, type Page } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { download, magic, openInEditor, openWithPdfJs, pdfDoc, pdfText } from "./helpers";

/** Four pages, each with a sentence and a made-up photo stored without loss: several MB. */
async function photoPdf(): Promise<Buffer> {
  const lib = await PDFDocument.create();
  const font = await lib.embedFont(StandardFonts.Helvetica);
  const [w, h] = [1000, 700];
  for (let n = 0; n < 4; n++) {
    const px = new Uint8Array(w * h * 3);
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i += 3) {
        const grain = ((x * 7919 + y * 104729 + n * 31) % 23) - 11;
        px[i] = 120 + 90 * Math.sin((x + n * 90) / 60) + grain;
        px[i + 1] = 125 + 80 * Math.cos(y / 45) + grain;
        px[i + 2] = 110 + 70 * Math.sin((x + y) / 80) + grain;
      }
    }
    const page = lib.addPage([595, 842]);
    page.drawText(`Holiday page ${n + 1}`, { x: 60, y: 780, font, size: 18 });
    const ref = lib.context.register(lib.context.flateStream(px, { Type: "XObject", Subtype: "Image", Width: w, Height: h, ColorSpace: "DeviceRGB", BitsPerComponent: 8 }));
    page.node.setXObject((await import("pdf-lib")).PDFName.of("Photo"), ref);
    page.node.addContentStream(lib.context.register(lib.context.flateStream("q 470 0 0 329 60 400 cm /Photo Do Q")));
  }
  return Buffer.from(await lib.save());
}

async function openPhotos(page: Page) {
  const buffer = await photoPdf();
  await openInEditor(page);
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles({ name: "holiday.pdf", mimeType: "application/pdf", buffer });
  await page.waitForURL("**/editor");
  await expect(page.getByTestId("page-canvas")).toBeVisible();
  return buffer.length;
}
async function openDialog(page: Page) {
  await page.getByTitle("Download options").click();
  await page.getByRole("menuitem", { name: /^Smaller PDF/ }).click();
  const dialog = page.getByTestId("compress-dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

test("an exact size gives a file just under it, and another size can be tried", async ({ page }) => {
  const original = await openPhotos(page);
  const dialog = await openDialog(page);
  for (const kb of [400, 100]) {
    await dialog.getByLabel("Largest size allowed").fill(String(kb));
    await dialog.getByRole("button", { name: "Make it smaller" }).click();
    const { name, bytes } = await (async () => {
      await expect(dialog.getByTestId("compress-result")).toContainText("% smaller", { timeout: 40_000 });
      if (kb === 400) return { name: null, bytes: null };
      return download(page, dialog.getByRole("button", { name: "Download" }));
    })();
    if (!bytes) { await dialog.getByRole("button", { name: "Try another size" }).click(); continue; }
    expect(name).toBe("holiday_compressed.pdf");
    expect(bytes.length).toBeLessThanOrEqual(kb * 1000);
    expect(bytes.length).toBeGreaterThan(kb * 1000 * 0.85);
    expect(bytes.length).toBeLessThan(original);
    const read = await openWithPdfJs(bytes);
    expect(read.pages).toBe(4);
    expect(read.text).toContain("Holiday page 1");
  }
  await expect(dialog).toHaveCount(0);
});

test("each level shows an estimate that matches what comes out", async ({ page }) => {
  await openPhotos(page);
  const dialog = await openDialog(page);
  const choice = dialog.getByRole("radio", { name: /^Balanced/ });
  await expect(choice).toContainText(/about [\d.]+ (KB|MB)/, { timeout: 40_000 });
  const [, value, unit] = (await choice.textContent())!.match(/about ([\d.]+) (KB|MB)/)!;
  const { bytes } = await (async () => {
    await dialog.getByRole("button", { name: "Make it smaller" }).click();
    await expect(dialog.getByTestId("compress-result")).toBeVisible({ timeout: 40_000 });
    return download(page, dialog.getByRole("button", { name: "Download" }));
  })();
  const about = Number(value) * (unit === "MB" ? 1_000_000 : 1000);
  expect(Math.abs(bytes.length - about) / about).toBeLessThan(0.1);
});

test("an impossible size is explained, and pages become pictures only when asked", async ({ page }) => {
  await openInEditor(page);
  const dialog = await openDialog(page);
  await dialog.getByLabel("Largest size allowed").fill("3");
  await dialog.getByRole("button", { name: "Make it smaller" }).click();
  await expect(dialog.getByRole("alert")).toContainText("can’t be reached", { timeout: 40_000 });
  await dialog.getByRole("button", { name: "Turn pages into pictures" }).click();
  await expect(dialog.getByTestId("compress-result")).toBeVisible({ timeout: 40_000 });
  const { bytes } = await download(page, dialog.getByRole("button", { name: "Download" }));
  expect(magic(bytes)).toBe("pdf");
  expect((await pdfDoc(bytes)).getPageCount()).toBe(3);
  expect(await pdfText(bytes)).not.toContain("Quarterly");
});

test("cancelling stops the work and leaves the document alone", async ({ page }) => {
  await openPhotos(page);
  const dialog = await openDialog(page);
  await dialog.getByLabel("Largest size allowed").fill("150");
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("page-canvas")).toBeVisible();
  await openDialog(page);
});
