import { writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { degrees, PDFDict, PDFDocument, PDFName, StandardFonts, type PDFHexString, type PDFString } from "pdf-lib";
import { download, downloadPdf, fx, openInEditor, pdfDoc, pdfPoint, pickTool, trackErrors } from "./helpers";
import { inkIn, renderWithPdfJs } from "./pdfjs-render";

const panelOf = (page: Page) => page.getByTestId("forms-panel");
const boxOf = (page: Page, name: string) => page.locator(`[data-testid=form-builder] [data-field="${name}"]`);

/** Two empty A4 pages; turned ones have a line to write on. */
async function blankFile(turn = 0) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 2; i++) {
    const page = doc.addPage([595.28, 841.89]);
    page.setRotation(degrees(turn));
    if (turn) {
      // Written sideways, so it reads normally once the page is turned.
      page.drawText("City:", { x: 100, y: 80, size: 12, font, rotate: degrees(90) });
      page.drawLine({ start: { x: 102, y: 115 }, end: { x: 102, y: 330 } });
    } else page.drawText(`Page ${i + 1}`, { x: 40, y: 800, size: 14, font });
  }
  const path = test.info().outputPath(`blank-${turn}.pdf`);
  writeFileSync(path, await doc.save());
  return path;
}

async function addField(page: Page, kind: string, x: number, y: number) {
  await panelOf(page).locator(`[data-field-kind=${kind}]`).click();
  const p = await pdfPoint(page, x, y);
  await page.mouse.click(p.x, p.y);
}

/** Back to the list of field kinds. */
async function deselect(page: Page) {
  await page.keyboard.press("Escape");
  await expect(panelOf(page).getByText("Add a field")).toBeVisible();
}

const near = (value: number, wanted: number, by = 1.5) => expect(Math.abs(value - wanted)).toBeLessThan(by);

test("finds the fields on a printed form, fills them in and saves", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page, fx("printed-form.pdf"));
  await pickTool(page, "forms");
  await panelOf(page).getByRole("button", { name: "Find fields automatically" }).click();
  await expect(page.getByTestId("forms-message")).toContainText("Added 37 fields");
  await expect(page.locator("[data-testid=form-builder] [data-field]")).toHaveCount(37);

  // One undo takes them all away again.
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("[data-testid=form-builder] [data-field]")).toHaveCount(0);
  await page.getByRole("button", { name: "Redo" }).click();
  await expect(page.locator("[data-testid=form-builder] [data-field]")).toHaveCount(37);

  await panelOf(page).getByRole("radio", { name: "Fill in" }).click();
  const form = page.getByTestId("form-fields");
  await expect(panelOf(page).getByText("Still needed (1)")).toBeVisible();
  await form.getByRole("textbox", { name: "Full name" }).click();
  await page.keyboard.type("Asha Gardener");
  await page.keyboard.press("Tab");
  await page.keyboard.type("31/02/1990");
  await page.keyboard.press("Tab");
  await expect(form.getByRole("textbox", { name: "Email" })).toBeFocused();
  await expect(panelOf(page).getByText("Please check")).toBeVisible();
  await form.getByRole("textbox", { name: "Date of birth" }).fill("28/02/1990");
  await form.getByRole("textbox", { name: "PAN" }).fill("ABCDE1234F999");
  await form.getByRole("checkbox", { name: "Female" }).click();
  await form.getByRole("radio", { name: "Payment method: Card" }).click();
  await form.getByRole("radio", { name: "Payment method: Bank transfer" }).click();
  await expect(panelOf(page).getByText("Please check")).toHaveCount(0);
  await expect(panelOf(page).getByText("6 of 35 filled in")).toHaveCount(0);
  await expect(panelOf(page).getByText("5 of 35 filled in")).toBeVisible();

  const { bytes } = await downloadPdf(page);
  const saved = (await pdfDoc(bytes)).getForm();
  expect(saved.getTextField("Full name").getText()).toBe("Asha Gardener");
  expect(saved.getTextField("PAN").getText()).toBe("ABCDE1234F");
  expect(saved.getCheckBox("Female").isChecked()).toBe(true);
  expect(saved.getRadioGroup("Payment method").getSelected()).toBe("Bank transfer");
  // Another reader draws the answers where the printed lines are.
  const drawn = await renderWithPdfJs(bytes, 1, 2);
  expect(inkIn(drawn, { x: 113, y: 80, width: 80, height: 14 })).toBeGreaterThan(0.03);
  expect(errors).toEqual([]);
});

test("adds every kind of field by clicking the page", async ({ page }) => {
  const errors = trackErrors(page);
  await openInEditor(page, await blankFile());
  await pickTool(page, "forms");
  const panel = panelOf(page);

  await addField(page, "text", 50, 740);
  await panel.getByLabel("Name", { exact: true }).fill("Full name");
  await panel.getByLabel("Name", { exact: true }).press("Enter");
  await panel.getByLabel("Must be filled in").click();
  await expect(boxOf(page, "Full name")).toContainText("Full name *");
  await deselect(page);

  await addField(page, "checkbox", 60, 700);
  await panel.getByLabel("Name", { exact: true }).fill("Agree");
  await panel.getByLabel("Name", { exact: true }).press("Enter");
  await expect(boxOf(page, "Agree")).toBeVisible();
  await deselect(page);

  // Choices keep coming until Escape, all for one question.
  await addField(page, "radio", 60, 660);
  await expect(page.locator("[data-testid=form-builder] [data-field]")).toHaveCount(3);
  const second = await pdfPoint(page, 100, 660);
  await page.mouse.click(second.x, second.y);
  await expect(page.locator("[data-testid=form-builder] [data-field]")).toHaveCount(4);
  await panel.getByLabel("This answer").fill("Large");
  await panel.getByLabel("This answer").press("Enter");
  await panel.getByLabel("Question").fill("Size");
  await panel.getByLabel("Question").press("Enter");
  await expect(boxOf(page, "Size")).toHaveCount(2);
  await deselect(page);

  await addField(page, "dropdown", 50, 620);
  await panel.getByLabel("Options", { exact: true }).fill("India\nNepal\nभारत");
  await panel.getByLabel("Options", { exact: true }).blur();
  await deselect(page);
  for (const [kind, y] of [["list", 560], ["date", 500], ["signature", 440], ["button", 380]] as const) {
    await addField(page, kind, 50, y);
    await expect(page.getByTestId("field-options")).toBeVisible();
    await deselect(page);
  }

  await panel.getByRole("radio", { name: "Fill in" }).click();
  const form = page.getByTestId("form-fields");
  await form.getByRole("textbox", { name: "Full name" }).fill("Asha");
  await form.getByRole("radio", { name: "Size: Large" }).click();
  await form.getByRole("combobox").first().selectOption("भारत");
  await form.getByRole("textbox", { name: "Date 1" }).fill("05/03/2026");
  await expect(form.getByRole("button", { name: /^Sign:/ })).toBeVisible();

  const { bytes } = await downloadPdf(page);
  const saved = (await pdfDoc(bytes)).getForm();
  expect(saved.getFields().map((f) => f.constructor.name).sort()).toEqual([
    "PDFButton", "PDFCheckBox", "PDFDropdown", "PDFOptionList", "PDFRadioGroup", "PDFSignature", "PDFTextField", "PDFTextField",
  ]);
  expect(saved.getTextField("Full name").isRequired()).toBe(true);
  expect(saved.getRadioGroup("Size").getSelected()).toBe("Large");
  expect(saved.getDropdown("Dropdown 1").getSelected()).toEqual(["भारत"]);
  const [at] = saved.getTextField("Full name").acroField.getWidgets().map((w) => w.getRectangle());
  near(at.x, 50);
  near(at.y + at.height / 2, 740);
  expect(errors).toEqual([]);
});

test("draws, moves, resizes, copies, lines up and deletes fields", async ({ page }) => {
  await openInEditor(page, await blankFile());
  await pickTool(page, "forms");
  const rects = async () => Object.fromEntries((await pdfDoc((await downloadPdf(page)).bytes)).getForm().getFields()
    .map((f) => [f.getName(), f.acroField.getWidgets()[0].getRectangle()]));
  const dragTo = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2);
    await page.mouse.move(to.x, to.y);
    await page.mouse.up();
  };

  await panelOf(page).locator("[data-field-kind=text]").click();
  await dragTo(await pdfPoint(page, 100, 700), await pdfPoint(page, 300, 660));
  await expect(boxOf(page, "Text 1")).toBeVisible();
  let r = (await rects())["Text 1"];
  near(r.x, 100); near(r.y, 660); near(r.width, 200, 2.5); near(r.height, 40, 2.5);

  await dragTo(await pdfPoint(page, 200, 680), await pdfPoint(page, 250, 580));
  await expect(async () => { r = (await rects())["Text 1"]; near(r.x, 150); near(r.y, 560); }).toPass();

  const corner = (await page.locator("[data-resize=se]").boundingBox())!;
  await dragTo({ x: corner.x + 10, y: corner.y + 10 }, { x: corner.x + 60, y: corner.y + 40 });
  await expect(async () => {
    const now = (await rects())["Text 1"];
    expect(now.width).toBeGreaterThan(r.width + 20);
    expect(now.height).toBeGreaterThan(r.height + 10);
    near(now.y + now.height, r.y + r.height);
  }).toPass();

  // Arrow keys nudge instead of turning the page.
  const before = (await rects())["Text 1"];
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowUp");
  await expect(async () => { const now = (await rects())["Text 1"]; near(now.x, before.x + 2, 0.1); near(now.y, before.y + 10, 0.1); }).toPass();

  await page.keyboard.press("ControlOrMeta+d");
  await expect(boxOf(page, "Text 2")).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await boxOf(page, "Text 1").click({ modifiers: ["Shift"] });
  await expect(page.getByTestId("field-options")).toContainText("2 fields selected");
  await panelOf(page).getByRole("button", { name: "Line up left edges" }).click();
  await expect(async () => { const all = await rects(); near(all["Text 1"].x, all["Text 2"].x, 0.01); }).toPass();

  await page.keyboard.press("Delete");
  await expect(page.locator("[data-testid=form-builder] [data-field]")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("[data-testid=form-builder] [data-field]")).toHaveCount(2);
});

test("adds up amounts while they are typed", async ({ page }) => {
  await openInEditor(page, await blankFile());
  await pickTool(page, "forms");
  const panel = panelOf(page);
  for (const y of [740, 700, 660]) {
    await addField(page, "text", 50, y);
    await expect(page.getByTestId("field-options")).toBeVisible();
    if (y !== 660) await deselect(page);
  }
  await panel.getByLabel("Kind of answer").selectOption("number");
  await panel.getByLabel("Work it out").selectOption("sum");
  await panel.getByRole("group", { name: "From these fields" }).getByLabel("Text 1").click();
  await expect(panel.getByRole("group", { name: "From these fields" }).getByLabel("Text 1")).toBeChecked();
  await panel.getByRole("group", { name: "From these fields" }).getByLabel("Text 2").click();
  await expect(panel.getByRole("group", { name: "From these fields" }).getByLabel("Text 2")).toBeChecked();
  await expect(panel.getByLabel("Locked (read-only)")).toBeChecked();

  await panel.getByRole("radio", { name: "Fill in" }).click();
  const form = page.getByTestId("form-fields");
  await form.getByRole("textbox", { name: "Text 1" }).fill("1200");
  await form.getByRole("textbox", { name: "Text 2" }).fill("34.5");
  const { bytes } = await downloadPdf(page);
  const total = (await pdfDoc(bytes)).getForm().getTextField("Text 3");
  expect(total.getText()).toBe("1234.5");
  // Other PDF readers go on adding up: the sum is stored the way Acrobat writes it.
  const actions = total.acroField.dict.lookup(PDFName.of("AA"), PDFDict);
  const script = actions.lookup(PDFName.of("C"), PDFDict).lookup(PDFName.of("JS")) as PDFString | PDFHexString;
  expect(script.decodeText()).toBe('AFSimple_Calculate("SUM", new Array("Text 1", "Text 2"));');
});

test("works on every page at once, and on turned pages", async ({ page }) => {
  await openInEditor(page, await blankFile(90));
  await pickTool(page, "forms");
  await panelOf(page).getByRole("button", { name: "On all 2 pages" }).click();
  await expect(page.getByTestId("forms-message")).toContainText("Added 2 fields on 2 pages");
  await expect(boxOf(page, "City")).toBeVisible();
  await panelOf(page).getByRole("radio", { name: "Fill in" }).click();
  await page.getByTestId("form-fields").getByRole("textbox", { name: "City" }).fill("Pune");
  const { bytes } = await downloadPdf(page);
  const saved = await pdfDoc(bytes);
  expect(saved.getForm().getFields().map((f) => f.getName()).sort()).toEqual(["City", "City 2"]);
  // The answer stands on the printed line, the right way up.
  const drawn = await renderWithPdfJs(bytes, 1, 2);
  expect(inkIn(drawn, { x: 116, y: 88, width: 26, height: 12 })).toBeGreaterThan(0.03);

  await page.getByRole("button", { name: "Undo" }).click();
  await page.getByRole("button", { name: "Undo" }).click();
  expect((await pdfDoc((await downloadPdf(page)).bytes)).getForm().getFields()).toHaveLength(0);
});

test("takes answers out to a file, clears them and brings them back", async ({ page }) => {
  await openInEditor(page, fx("form.pdf"));
  await pickTool(page, "forms");
  const panel = panelOf(page);
  await panel.getByRole("radio", { name: "Fill in" }).click();
  const form = page.getByTestId("form-fields");
  await form.getByRole("textbox", { name: "full_name" }).fill("Asha, “Gardener”");
  await form.getByRole("checkbox", { name: "subscribe" }).click();
  const files = [await download(page, panel.getByRole("button", { name: "XFDF" })), await download(page, panel.getByRole("button", { name: "CSV" }))];
  expect(files.map((f) => f.name)).toEqual(["form-answers.xfdf", "form-answers.csv"]);

  for (const file of files) {
    await panel.getByRole("button", { name: "Clear" }).click();
    await page.getByRole("button", { name: "Clear form" }).click();
    await expect(form.getByRole("textbox", { name: "full_name" })).toHaveValue("");
    await expect(form.getByRole("checkbox", { name: "subscribe" })).toHaveAttribute("aria-checked", "false");
    await page.getByTestId("form-data-file").setInputFiles({ name: file.name, mimeType: "text/plain", buffer: Buffer.from(file.bytes) });
    await expect(form.getByRole("textbox", { name: "full_name" })).toHaveValue("Asha, “Gardener”");
    await expect(form.getByRole("checkbox", { name: "subscribe" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("forms-message")).toContainText("Filled in");
  }

  await panel.getByRole("button", { name: "Make answers permanent" }).click();
  await page.getByRole("button", { name: "Make permanent" }).click();
  await expect(form).toHaveCount(0);
  expect((await pdfDoc((await downloadPdf(page)).bytes)).getForm().getFields()).toHaveLength(0);
});

test("a found signature field can be signed", async ({ page }) => {
  await openInEditor(page, fx("printed-form.pdf"));
  await pickTool(page, "forms");
  await panelOf(page).getByRole("button", { name: "Find fields automatically" }).click();
  await expect(page.getByTestId("forms-message")).toBeVisible();
  await panelOf(page).getByRole("radio", { name: "Fill in" }).click();
  await page.getByRole("button", { name: "Sign: Signature of applicant" }).click();
  await expect(page.locator('button[data-tool="sign"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("dialog")).toBeVisible();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("adds and fills a field by touch", async ({ page }) => {
    await openInEditor(page, await blankFile());
    await page.locator('button[data-tool="forms"]').tap();
    await panelOf(page).locator("[data-field-kind=text]").tap();
    await expect(panelOf(page)).toHaveCount(0);
    const p = await pdfPoint(page, 60, 700);
    await page.touchscreen.tap(p.x, p.y);
    await expect(boxOf(page, "Text 1")).toBeVisible();
    await page.getByRole("button", { name: "Field options" }).tap();
    await expect(page.getByTestId("field-options")).toBeVisible();
    await panelOf(page).getByRole("radio", { name: "Fill in" }).tap();
    await panelOf(page).getByRole("button", { name: "Hide panel" }).tap();
    await page.getByTestId("form-fields").getByRole("textbox", { name: "Text 1" }).fill("Pune");
    expect((await pdfDoc((await downloadPdf(page)).bytes)).getForm().getTextField("Text 1").getText()).toBe("Pune");
  });
});
