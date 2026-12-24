import { expect, test } from "@playwright/test";
import { fx, openInEditor } from "./helpers";

test("the browser accepts and uses embedded CFF fonts", async ({ page }) => {
  await openInEditor(page, fx("cff-fonts.pdf"));
  await expect.poll(() => page.evaluate(() => [...document.fonts].map((f) => f.family.replace(/["']/g, "")).filter((f) => /\+Inter/.test(f)).sort()))
    .toEqual(["AAAAAA+InterOne", "BBBBBB+InterTwo", "CCCCCC+InterThree"]);
});
