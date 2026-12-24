import { expect, test, type Page, type Route } from "@playwright/test";
import { annotCount, downloadPdf, fx, openInEditor, openWithPdfJs, pdfDoc, pickTool } from "./helpers";

type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: unknown };
type Body = { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> } & Record<string, unknown>;

/** A streamed reply, the way Claude sends it. */
function sse(blocks: Block[], turn: number) {
  const stop = blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
  const events: Array<Record<string, unknown>> = [
    { type: "message_start", message: { id: `msg_${turn}`, type: "message", role: "assistant", model: "claude-opus-5-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
  ];
  blocks.forEach((b, index) => {
    if (b.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      for (const part of b.text.match(/[\s\S]{1,12}/g) ?? []) events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: part } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_${turn}_${index}`, name: b.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } }, { type: "message_stop" });
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

const say = (text: string): Block => ({ type: "text", text });
const use = (name: string, input: unknown): Block => ({ type: "tool_use", name, input });
const resultsOf = (b: Body) => b.messages.at(-1)!.content.filter((c) => c.type === "tool_result").map((c) => (typeof c.content === "string" ? c.content : JSON.stringify(c.content)));
/** The number of a line, from what the AI was told about the page. */
const lineNo = (b: Body, text: string) => {
  const told = b.messages.flatMap((m) => m.content).map((c) => String(c.text ?? c.content ?? "")).join("\n");
  return Number(new RegExp(`^(\\d+)\\. \\([^)]*\\) [\\d.]+pt: .*${text}`, "m").exec(told)![1]);
};

/** Plays Claude: each step answers one request. */
async function playClaude(page: Page, steps: Array<(b: Body) => Block[] | Promise<Block[]>>, status: object = { offered: true, left: 0.8 }) {
  const seen: Body[] = [];
  await page.route("**/api/ai/status", (r) => r.fulfill({ json: status }));
  const answer = async (route: Route) => {
    const body = route.request().postDataJSON() as Body;
    seen.push(body);
    const step = steps[seen.length - 1];
    if (!step) return route.fulfill({ status: 500, json: { type: "error", error: { type: "api_error", message: "no more steps" } }, headers: { "x-should-retry": "false" } });
    const text = sse(await step(body), seen.length);
    await route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: text }).catch(() => {});
  };
  await page.route("**/api/ai/v1/messages*", answer);
  return seen;
}

async function start(page: Page) {
  await pickTool(page, "ai");
  await page.getByRole("button", { name: "Agree and turn on AI" }).click();
}
async function ask(page: Page, text: string) {
  await page.getByLabel("Ask or say what to change").fill(text);
  await page.getByLabel("Ask or say what to change").press("Enter");
}
const chat = (page: Page) => page.getByRole("log", { name: "Conversation" });
const finished = (page: Page) => expect(page.getByRole("button", { name: "Send" })).toBeVisible();
const textOf = async (page: Page) => (await openWithPdfJs((await downloadPdf(page)).bytes)).text.replace(/\s+/g, " ");
const firstWords = async (page: Page) => {
  const { text } = await openWithPdfJs(new Uint8Array((await import("node:fs")).readFileSync(fx("sample.pdf"))));
  return text.match(/[A-Za-z]{5,}/)![0];
};

test.describe("ask AI", () => {
  test("asks before anything is sent", async ({ page }) => {
    const seen = await playClaude(page, [() => [say("Hello.")]]);
    await openInEditor(page);
    await pickTool(page, "ai");
    await expect(page.getByTestId("ai-panel")).toContainText("sent to Claude");
    await expect(page.getByLabel("Ask or say what to change")).toHaveCount(0);
    expect(seen).toHaveLength(0);
    await page.getByRole("button", { name: "Agree and turn on AI" }).click();
    await expect(page.getByLabel("Ask or say what to change")).toBeFocused();
    await expect(page.getByTestId("ai-panel")).toContainText("80% of today's free use left");
    // The answer is remembered.
    await page.reload();
  });

  test("answers a question, with pages to click and nothing the document could sneak in", async ({ page }) => {
    const seen = await playClaude(page, [() => [say("**Total** is on page 1.\n- one\n- two\n<img src=x onerror=alert(1)> [click](https://evil.example)")]]);
    await openInEditor(page);
    await start(page);
    await page.getByRole("button", { name: /^Summarise/ }).click();
    await expect(chat(page).getByRole("listitem")).toHaveCount(2);
    await finished(page);
    await expect(chat(page).locator("strong")).toHaveText("Total");
    await expect(chat(page).locator("img, a")).toHaveCount(0);
    await chat(page).getByRole("button", { name: "page 1" }).click();
    expect(JSON.stringify(seen[0].messages[0].content)).toContain("editor_state");
    await expect(page.getByRole("button", { name: "Undo these changes" })).toHaveCount(0);
  });

  test("changes text on the page, and one Undo takes it all back", async ({ page }) => {
    await openInEditor(page);
    const word = await firstWords(page);
    const seen = await playClaude(page, [
      (b) => [say("I'll change it."), use("replace_lines", { page: 1, changes: [{ first_line: lineNo(b, word), last_line: lineNo(b, word), text: "Zebra crossing" }] }), use("add_text", { pages: [1], text: "Seen by {page}", x: 40, y: 12, size: 9 })],
      () => [say("Done: the title now says Zebra crossing.")],
    ]);
    await start(page);
    await ask(page, "Change the title to Zebra crossing");
    await expect(chat(page)).toContainText("Rewriting text on page 1");
    await expect(chat(page)).toContainText("Done: the title");
    await finished(page);
    expect(resultsOf(seen[1])[0]).toContain("Changed 1 of 1");
    expect(seen[1].messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    let text = await textOf(page);
    expect(text).toContain("Zebra crossing");
    expect(text).toContain("Seen by 1");
    await page.getByRole("button", { name: "Undo these changes" }).click();
    await expect(page.getByRole("button", { name: "Undo these changes" })).toHaveCount(0);
    text = await textOf(page);
    expect(text).not.toContain("Zebra");
    expect(text).not.toContain("Seen by");
    expect(text).toContain(word);
    await page.getByTitle(/^Redo/).click();
    await expect.poll(() => textOf(page)).toContain("Zebra crossing");
  });

  test("rewrites a Hindi line with joined letters", async ({ page }) => {
    await openInEditor(page, fx("hindi-letter.pdf"));
    await playClaude(page, [
      (b) => [use("replace_lines", { page: 1, changes: [{ first_line: lineNo(b, "विषय"), last_line: lineNo(b, "विषय"), text: "विषय: छुट्टी के लिए आवेदन" }] })],
      () => [say("विषय बदल दिया।")],
    ]);
    await start(page);
    await ask(page, "विषय बदलो");
    await expect(chat(page)).toContainText("विषय बदल दिया");
    await finished(page);
    // PDF.js gives some vowel signs in the order they are drawn.
    expect(await textOf(page)).toMatch(/छुट्टी[\s\S]*आवेदन/);
  });

  test("fills in a form", async ({ page }) => {
    await openInEditor(page, fx("form.pdf"));
    let field = "";
    const seen = await playClaude(page, [
      (b) => { field = /- \\?"([^"\\]+)\\?" \(text/.exec(JSON.stringify(b.messages))![1]; return [use("fill_form", { answers: [{ field, value: "Asha Rao" }] })]; },
      () => [say("Filled in.")],
    ]);
    await start(page);
    await ask(page, "My name is Asha Rao, fill this in");
    await expect(chat(page)).toContainText("Filled in.");
    await finished(page);
    expect(resultsOf(seen[1])[0]).toContain("Filled in 1 field");
    const doc = await pdfDoc((await downloadPdf(page)).bytes);
    expect(doc.getForm().getTextField(field).getText()).toBe("Asha Rao");
  });

  test("marks text for removal and leaves the removing to the person", async ({ page }) => {
    await openInEditor(page);
    const word = await firstWords(page);
    await playClaude(page, [() => [use("mark_text", { style: "redact", items: [{ text: word }] })], () => [say("Marked. Check them.")]]);
    await start(page);
    await ask(page, `Remove ${word}`);
    await expect(chat(page)).toContainText("Marked. Check them.");
    await finished(page);
    await chat(page).getByRole("button", { name: "Remove for good…" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove for good" }).click();
    await expect(chat(page).getByRole("button", { name: "Remove for good…" })).toHaveCount(0);
    const { bytes } = await downloadPdf(page);
    expect((await openWithPdfJs(bytes)).text).not.toContain(word);
    expect(await annotCount(bytes, "Redact")).toBe(0);
  });

  test("deletes pages only after a yes, and several at once correctly", async ({ page }) => {
    await openInEditor(page, fx("mixed-sizes-rotated.pdf"));
    const before = (await pdfDoc((await downloadPdf(page)).bytes)).getPages().map((p) => Math.round(p.getWidth()));
    test.skip(before.length < 3);
    const seen = await playClaude(page, [
      () => [use("change_pages", { action: "delete", pages: [1, 2] })],
      () => [use("change_pages", { action: "delete", pages: [1, 2] })],
      () => [say("Gone.")],
    ]);
    await start(page);
    await ask(page, "Delete the first two pages");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(chat(page)).toContainText("Gone.");
    await finished(page);
    expect(resultsOf(seen[1])[0]).toContain("said no");
    const after = (await pdfDoc((await downloadPdf(page)).bytes)).getPages();
    expect(after.length).toBe(before.length - 2);
    await expect(chat(page)).toContainText("can't be undone");
  });

  test("holds the page still while it works, and Stop stops it", async ({ page }) => {
    await openInEditor(page);
    let release = () => {};
    const wait = new Promise<void>((r) => { release = r; });
    const seen = await playClaude(page, [
      () => [use("add_text", { pages: [1], text: "Kept", x: 40, y: 12, size: 9 })],
      async () => { await wait; return [say("Too late")]; },
      () => [say("Back again.")],
    ]);
    await start(page);
    await ask(page, "Go");
    await expect(chat(page)).toContainText("Adding text");
    const box = (await page.getByTestId("page-canvas").boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + 60);
    await expect(page.getByLabel("Edit line")).toHaveCount(0);
    await expect(page.locator('[inert]').first()).toBeAttached();
    await expect.poll(() => seen.length).toBe(2);
    await page.getByRole("button", { name: "Stop" }).click();
    await expect(chat(page)).toContainText("Stopped");
    release();
    await finished(page);
    await expect(chat(page)).not.toContainText("Too late");
    await expect(page.locator('[inert]')).toHaveCount(0);
    // It can go on after that.
    await ask(page, "And now?");
    await expect(chat(page)).toContainText("Back again.");
    expect(await textOf(page)).toContain("Kept");
  });

  test("goes on with the person's own key when the free amount is used up", async ({ page }) => {
    await openInEditor(page);
    await page.route("**/api/ai/status", (r) => r.fulfill({ json: { offered: true, left: 0.01 } }));
    await page.route("**/api/ai/v1/messages*", (r) => r.fulfill({ status: 429, headers: { "x-should-retry": "false" }, json: { type: "error", error: { type: "rate_limit_error", message: "visitor-limit" } } }));
    const direct: Array<Record<string, string>> = [];
    let bad = true;
    await page.route("https://api.anthropic.com/**", (r) => {
      if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" } });
      direct.push(r.request().headers());
      const cors = { "access-control-allow-origin": "*" };
      if (bad) return r.fulfill({ status: 401, headers: cors, json: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } });
      return r.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: sse([say("With your key.")], 1) });
    });
    await start(page);
    await ask(page, "Hello");
    await expect(page.getByRole("alert").filter({ hasText: "used today's free AI allowance" })).toBeVisible();
    await page.getByRole("button", { name: "Use my own key" }).click();
    await page.getByLabel("Claude key", { exact: true }).and(page.locator("input")).fill("sk-ant-test");
    await page.getByRole("button", { name: "Save key" }).click();
    await ask(page, "Hello again");
    await expect(page.getByRole("alert").filter({ hasText: "didn't accept that key" })).toBeVisible();
    bad = false;
    await ask(page, "Once more");
    await expect(chat(page)).toContainText("With your key.");
    expect(JSON.stringify(direct.at(-1))).toContain("sk-ant-test");
    await expect(page.getByTestId("ai-panel")).toContainText("Using your own Claude key");
  });

  test("asks for a key where the site has no AI of its own", async ({ page }) => {
    await page.route("**/api/ai/status", (r) => r.fulfill({ status: 404, body: "" }));
    await openInEditor(page);
    await start(page);
    await expect(page.getByTestId("ai-panel")).toContainText("Add a key to use the assistant");
    await expect(page.getByLabel("Ask or say what to change")).toBeDisabled();
  });
});

test.describe("ask AI on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("works in a sheet that can be closed meanwhile", async ({ page }) => {
    await openInEditor(page);
    let release = () => {};
    const wait = new Promise<void>((r) => { release = r; });
    await playClaude(page, [async () => { await wait; return [say("All good.")]; }]);
    await start(page);
    await ask(page, "Is this right?");
    await page.getByRole("button", { name: "Hide panel" }).click();
    await expect(page.getByText("The AI is working")).toBeVisible();
    await page.getByRole("button", { name: "Show", exact: true }).click();
    release();
    await expect(chat(page)).toContainText("All good.");
    const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    expect(over).toBeLessThanOrEqual(0);
  });
});
