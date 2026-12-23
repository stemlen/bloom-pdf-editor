import { expect, test } from "@playwright/test";
import { download, downloadPdf, editLine, magic, openInEditor, pdfDoc, pdfPoint, pdfText, zipText } from "./helpers";

test("an unedited download is a valid copy of the original", async ({ page }) => {
  await openInEditor(page);
  const { name, bytes } = await downloadPdf(page);
  expect(name).toBe("sample.pdf");
  expect((await pdfDoc(bytes)).getPageCount()).toBe(3);
  expect(await pdfText(bytes)).toContain("Quarterly Garden Report");
});

test("the Word choice in the download menu gives an editable document", async ({ page }) => {
  await openInEditor(page);
  await editLine(page, await pdfPoint(page, 120, 670), "Contact: word@bloompdf.app");
  await page.getByTitle("Download options").click();
  const { name, bytes } = await download(page, page.getByRole("menuitem", { name: /^Word document/ }));
  expect(name).toBe("sample.docx");
  const xml = await zipText(bytes, "word/document.xml");
  const words = xml.replace(/<[^>]+>/g, "");
  expect(words).toContain("Quarterly Garden Report");
  expect(words).toContain("word@bloompdf.app");
  expect(words).toContain("Appendix");
});

test("downloading twice gives the same file, and later edits are still added", async ({ page }) => {
  await openInEditor(page);
  await editLine(page, await pdfPoint(page, 120, 670), "Contact: first@bloompdf.app");
  const one = (await downloadPdf(page)).bytes;
  const two = (await downloadPdf(page)).bytes;
  expect(await pdfText(two)).toBe(await pdfText(one));
  await editLine(page, await pdfPoint(page, 120, 670), "Contact: second@bloompdf.app");
  const three = await pdfText((await downloadPdf(page)).bytes);
  expect(three).toContain("second@bloompdf.app");
  expect(three).not.toContain("first@bloompdf.app");
});

test("a smaller PDF shrinks the photo", async ({ page }) => {
  await openInEditor(page);
  const original = (await downloadPdf(page)).bytes.length;
  await page.getByTitle("Download options").click();
  await page.getByRole("menuitem", { name: /^Smaller PDF/ }).click();
  const { name, bytes } = await download(page, page.getByRole("menuitem", { name: /^As small as possible/ }));
  expect(magic(bytes)).toBe("pdf");
  expect((await pdfDoc(bytes)).getPageCount()).toBe(3);
  expect(bytes.length).toBeLessThanOrEqual(original);
  expect(name).toMatch(/^sample(_compressed)?\.pdf$/);
});
