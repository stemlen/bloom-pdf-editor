import { test, expect, type Page } from "@playwright/test";
import { downloadPdf, openInEditor, pickTool, pdfPoint } from "./helpers";

/** Lines of page 1 as [left, right, baseline, text]. */
async function lines(page: Page) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdf = await pdfjs.getDocument({ data: new Uint8Array((await downloadPdf(page)).bytes), verbosity: 0 }).promise;
  const { items } = await (await pdf.getPage(1)).getTextContent();
  const rows = new Map<number, { x: number; r: number; text: string }>();
  for (const i of items as Array<{ str: string; transform: number[]; width: number }>) {
    if (!i.str.trim()) continue;
    const y = Math.round(i.transform[5]);
    const row = rows.get(y) ?? { x: Infinity, r: 0, text: "" };
    rows.set(y, { x: Math.min(row.x, i.transform[4]), r: Math.max(row.r, i.transform[4] + i.width), text: `${row.text} ${i.str}`.trim() });
  }
  return [...rows].sort((a, b) => b[0] - a[0]).map(([y, l]) => ({ y, ...l, text: l.text.replace(/\s+/g, " ") }));
}

async function dragEdge(page: Page, by: number) {
  const at = await pdfPoint(page, 100, 728);
  await page.mouse.click(at.x, at.y);
  const box = (await page.getByTestId("widen-text").boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + by / 2, y, { steps: 4 });
  await page.mouse.move(x + by, y, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByTestId("widen-text")).toHaveCount(0);
}

test("dragging the edge of a text box wraps its paragraph to the new width", async ({ page }) => {
  await openInEditor(page);
  const before = await lines(page);
  const words = before.slice(1, 4).map((l) => l.text).join(" ");

  // Narrower than its place allows: nothing may run into the line below.
  await dragEdge(page, -250);
  await expect(page.getByText("no free space below")).toBeVisible();
  expect(await lines(page)).toEqual(before);

  await dragEdge(page, -45);
  const narrow = await lines(page);
  expect(narrow.slice(1, 4).map((l) => l.text).join(" ")).toBe(words);
  expect(Math.max(...narrow.slice(1, 4).map((l) => l.r))).toBeLessThan(Math.max(...before.slice(1, 4).map((l) => l.r)) - 40);
  expect(narrow.map((l) => l.y)).toEqual(before.map((l) => l.y));

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(async () => (await lines(page)).map((l) => l.text)).toEqual(before.map((l) => l.text));

  // As far as the page goes.
  await dragEdge(page, 2000);
  const wide = await lines(page);
  expect(wide[1].r).toBeGreaterThan(before[1].r + 20);
  expect(wide[1].r).toBeLessThan(595);
  expect(wide[1].y).toBe(before[1].y);
  expect(wide.find((l) => l.text.startsWith("Contact"))).toEqual(before.find((l) => l.text.startsWith("Contact")));
});

test("the AI panel can be made wider and stays so", async ({ page }) => {
  await openInEditor(page);
  await pickTool(page, "ai");
  const panel = page.getByTestId("ai-panel");
  const edge = page.getByRole("separator", { name: "Panel width" });
  const box = (await edge.boundingBox())!;
  await page.mouse.move(box.x + 4, 400);
  await page.mouse.down();
  await page.mouse.move(box.x - 150, 400, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeGreaterThan(470);
  await page.reload();
  await pickTool(page, "ai");
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeGreaterThan(470);
});
