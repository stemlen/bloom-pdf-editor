import { expect, test, type Page, type Route } from "@playwright/test";
import { annotCount, downloadPdf, fx, openInEditor, openWithPdfJs, pdfDoc, pdfText, pickTool } from "./helpers";

type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: unknown };
type Body = { messages: Array<{ role: string; content: unknown }> } & Record<string, unknown>;

/** A streamed reply in the format of Sarvam and most others. */
function stream(blocks: Block[], turn: number) {
  const send = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  let n = 0;
  return [
    send({ role: "assistant" }), send({ reasoning_content: "Let me see." }), send({ content: "\n\n" }),
    ...blocks.flatMap((b) => {
      if (b.type === "text") return (b.text.match(/[\s\S]{1,12}/g) ?? []).map((content) => send({ content }));
      const index = n++;
      const args = JSON.stringify(b.input);
      return [
        send({ tool_calls: [{ index, id: `call_${turn}_${index}`, type: "function", function: { name: b.name, arguments: "" } }] }),
        send({ tool_calls: [{ index, function: { arguments: args.slice(0, 9) } }] }), send({ tool_calls: [{ index, function: { arguments: args.slice(9) } }] }),
      ];
    }),
    send({}, n ? "tool_calls" : "stop"), "data: [DONE]\n\n",
  ].join("");
}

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
const resultsOf = (b: Body) => b.messages.slice(b.messages.findLastIndex((m) => m.role === "assistant") + 1).map((m) => String(m.content));
/** The number of a line, from what the AI was told about the page. */
const lineNo = (b: Body, text: string) => {
  const told = b.messages.map((m) => String(m.content)).join("\n");
  return Number(new RegExp(`^(\\d+)\\. \\([^)]*\\) [\\d.]+pt[^:]*: .*${text}`, "m").exec(told)![1]);
};

/** Plays the AI: each step answers one request. */
async function playAi(page: Page, steps: Array<(b: Body) => Block[] | Promise<Block[]>>, status: object = { offered: true, left: 0.8, images: false, context: 128000 }) {
  const seen: Body[] = [];
  await page.route("**/api/ai/status", (r) => r.fulfill({ json: status }));
  const answer = async (route: Route) => {
    const body = route.request().postDataJSON() as Body;
    seen.push(body);
    const step = steps[seen.length - 1];
    if (!step) return route.fulfill({ status: 500, json: { error: { message: "no more steps" } } });
    const text = stream(await step(body), seen.length);
    await route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: text }).catch(() => {});
  };
  await page.route("**/api/ai/chat/completions", answer);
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
    const seen = await playAi(page, [() => [say("Hello.")]]);
    await openInEditor(page);
    await pickTool(page, "ai");
    await expect(page.getByTestId("ai-panel")).toContainText("sent to Sarvam AI");
    await expect(page.getByLabel("Ask or say what to change")).toHaveCount(0);
    expect(seen).toHaveLength(0);
    await page.getByRole("button", { name: "Agree and turn on AI" }).click();
    await expect(page.getByLabel("Ask or say what to change")).toBeFocused();
    await expect(page.getByTestId("ai-panel")).toContainText("80% of today's free use left");
    // The answer is remembered.
    await page.reload();
  });

  test("asks for missing details in a form, then writes the letter with them", async ({ page }) => {
    const questions = [{ label: "Your name", example: "Rahul Sharma" }, { label: "Class" }, { label: "Roll number" }];
    const seen = await playAi(page, [
      () => [use("ask_person", { intro: "I need these for the letter.", questions })],
      () => [use("change_pages", { action: "insert_blank", pages: [1] })],
      () => [use("write_document", { page: 1, layout: "letter", blocks: [{ kind: "text", text: "To\nThe Principal\n\nSubject: Leave\n\nPlease grant me leave.\n\nAsha Rao\nClass 8 B" }] })],
      () => [say("The letter is on page 1.")],
      () => [use("ask_person", { intro: "Which day?", questions: [{ label: "Date" }] })],
      () => [say("Noted.")],
      () => [use("ask_person", { intro: "One more thing.", questions: [{ label: "Reason" }] })],
    ]);
    await openInEditor(page);
    await start(page);
    await ask(page, "write a leave letter to the principal");
    const form = page.getByRole("form", { name: "Details needed" });
    await expect(form.getByLabel("Your name")).toBeFocused();
    await page.keyboard.type("Asha Rao");
    await page.keyboard.press("Tab");
    await page.keyboard.type("8 B");
    await page.keyboard.press("Enter");
    await finished(page);
    await expect(form).toHaveCount(0);
    await expect(chat(page)).toContainText("Your name: Asha Rao");
    expect(resultsOf(seen[1])[0]).toMatch(/Your name: Asha Rao\nClass: 8 B\nRoll number: \(no answer/);
    expect(await textOf(page)).toContain("Please grant me leave.");
    // An answer can also be written in the message box.
    await ask(page, "change the date");
    await expect(form).toBeVisible();
    await ask(page, "tomorrow");
    await finished(page);
    expect(resultsOf(seen[5])[0]).toContain("wrote instead: tomorrow");
    // Stop ends the wait.
    await ask(page, "and the reason");
    await expect(form).toBeVisible();
    await page.getByRole("button", { name: "Stop" }).click();
    await finished(page);
    await expect(form).toHaveCount(0);
    expect(seen).toHaveLength(7);
  });

  test("answers a question, with pages to click and nothing the document could sneak in", async ({ page }) => {
    const seen = await playAi(page, [() => [say("**Total** is on page 1.\n- one\n- two\n<img src=x onerror=alert(1)> [click](https://evil.example)")]]);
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
    const seen = await playAi(page, [
      (b) => [say("I'll change it."), use("replace_lines", { page: 1, changes: [{ first_line: lineNo(b, word), last_line: lineNo(b, word), text: "Zebra crossing" }] }), use("add_text", { pages: [1], text: "Seen by {page}", x: 40, y: 12, size: 9 })],
      () => [say("Done: the title now says Zebra crossing.")],
    ]);
    await start(page);
    await ask(page, "Change the title to Zebra crossing");
    await expect(chat(page)).toContainText("Rewriting text on page 1");
    await expect(chat(page)).toContainText("Done: the title");
    await finished(page);
    expect(resultsOf(seen[1])[0]).toContain("Changed 1 of 1");
    expect(seen[1].messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool"]);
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
    await playAi(page, [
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
    const seen = await playAi(page, [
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
    await playAi(page, [() => [use("mark_text", { style: "redact", items: [{ text: word }] })], () => [say("Marked. Check them.")]]);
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
    const seen = await playAi(page, [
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
    const seen = await playAi(page, [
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
    await page.route("**/api/ai/chat/completions", (r) => r.fulfill({ status: 429, json: { error: { message: "visitor-limit" } } }));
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
    await page.getByRole("combobox", { name: "Service" }).selectOption("claude");
    await page.getByLabel("Key", { exact: true }).fill("sk-ant-test");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("combobox", { name: "Model" })).toHaveValue("claude-opus-5-6");
    await page.getByRole("button", { name: "Save and use" }).click();
    await ask(page, "Hello again");
    await expect(page.getByRole("alert").filter({ hasText: "didn't accept that key" })).toBeVisible();
    bad = false;
    await ask(page, "Once more");
    await expect(chat(page)).toContainText("With your key.");
    expect(JSON.stringify(direct.at(-1))).toContain("sk-ant-test");
    await expect(page.getByTestId("ai-panel")).toContainText("Claude Opus 5.6, with your own key");
  });

  test("lets people pick any model their key can use, and goes on with the same conversation", async ({ page }) => {
    await openInEditor(page);
    const site = await playAi(page, [() => [say("First answer.")]]);
    const direct: Array<{ key: string; body: Body }> = [];
    await page.route("https://generativelanguage.googleapis.com/**", async (r) => {
      const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
      const key = r.request().headers().authorization;
      if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers });
      if (r.request().url().endsWith("/models")) {
        if (key !== "Bearer good") return r.fulfill({ status: 400, headers, json: [{ error: { message: "API key not valid" } }] });
        return r.fulfill({ headers, json: { data: [{ id: "models/gemini-a" }, { id: "models/gemini-b" }, { id: "models/embed-x" }] } });
      }
      direct.push({ key, body: r.request().postDataJSON() });
      return r.fulfill({ headers: { ...headers, "content-type": "text/event-stream" }, body: stream(direct.length === 1 ? [use("look_at_page", { page: 1 })] : [say("I see it.")], direct.length) });
    });
    await start(page);
    await ask(page, "One");
    await expect(chat(page)).toContainText("First answer.");
    await finished(page);
    await page.getByRole("button", { name: "AI model and key" }).click();
    await page.getByRole("combobox", { name: "Service" }).selectOption("gemini");
    await page.getByLabel("Key", { exact: true }).fill("bad");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "didn't accept that key" })).toBeVisible();
    await page.getByLabel("Key", { exact: true }).fill("good");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("button", { name: "Save and use" })).toBeDisabled();
    await expect(page.getByRole("combobox", { name: "Model" }).locator("option")).toHaveText(["Choose a model", "gemini-b", "gemini-a"]);
    await page.getByRole("combobox", { name: "Model" }).selectOption("gemini-b");
    await page.getByRole("button", { name: "Save and use" }).click();
    await ask(page, "Two");
    await expect(chat(page)).toContainText("I see it.");
    expect(site).toHaveLength(1);
    expect(direct[0].body.model).toBe("gemini-b");
    const sent = JSON.stringify(direct[1].body.messages);
    expect(sent).toContain("First answer.");
    expect(sent).toContain("data:image/jpeg;base64,");
    // The site's model keeps its notes to itself.
    expect(JSON.stringify(direct[0].body.messages)).not.toContain("reasoning_content");
    // Removing the key goes back to the site's own AI.
    await page.getByRole("button", { name: "AI model and key" }).click();
    await page.getByRole("button", { name: "Remove key" }).click();
    await expect(page.getByTestId("ai-panel")).toContainText("Sarvam AI, 80%");
  });

  test("starts with the person's own AI where the site has none", async ({ page }) => {
    await page.route("**/api/ai/status", (r) => r.fulfill({ status: 404, body: "" }));
    await openInEditor(page);
    await pickTool(page, "ai");
    await expect(page.getByTestId("ai-panel")).toContainText("Free AI use isn't available here");
    await expect(page.getByTestId("ai-panel")).not.toContainText("sent to Sarvam");
    await page.getByRole("combobox", { name: "Service" }).selectOption("other");
    await page.getByLabel("Address").fill("http://not-safe.example/v1");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "starting with https" })).toBeVisible();
    await page.route("https://llm.example/**", (r) => r.fulfill({ status: 404, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }, body: "" }));
    await page.getByLabel("Address").fill("https://llm.example/v1");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("textbox", { name: "Model" }).fill("my-model");
    await page.getByRole("button", { name: "Save and use" }).click();
    await expect(page.getByTestId("ai-panel")).toContainText("my-model, with your own key");
    await expect(page.getByLabel("Ask or say what to change")).toBeEnabled();
  });

  test("goes to a page when asked, and shows what it changes on another one", async ({ page }) => {
    await playAi(page, [
      () => [use("go_to_page", { page: 3 })],
      () => [say("Here is page 3.")],
      () => [use("read_pages", { from: 1, to: 1 })],
      () => [use("draw_shape", { page: 1, shape: "circle", picture: 1 })],
      () => [say("I drew a circle on the picture on page 1.")],
    ]);
    await openInEditor(page);
    await start(page);
    await ask(page, "jump to page 3");
    await finished(page);
    await expect(page.getByTestId("page-canvas")).toHaveAttribute("data-page", "3");
    await expect(page.locator('[data-page-slot="2"]')).toBeInViewport();
    await ask(page, "circle the picture on page 1");
    await finished(page);
    await expect(page.getByTestId("page-canvas")).toHaveAttribute("data-page", "1");
    expect(await annotCount((await downloadPdf(page)).bytes, "Circle")).toBe(1);
  });

  test("writes by hand, and the writing can be picked, moved and undone", async ({ page }) => {
    await playAi(page, [
      () => [use("write_by_hand", { page: 1, text: "Asha Example", near: "hello@bloompdf.app" })],
      () => [say("I wrote the name.")],
    ]);
    await openInEditor(page);
    await start(page);
    await ask(page, "write my name with a pen");
    await finished(page);
    expect(await annotCount((await downloadPdf(page)).bytes, "Ink")).toBe(1);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(async () => annotCount((await downloadPdf(page)).bytes, "Ink")).toBe(0);
  });

  test("takes a watermark off some pages in one step, and Undo brings it back as faint as before", async ({ page }) => {
    await playAi(page, [
      () => [use("add_watermark", { text: "happy" })],
      () => [say("Added.")],
      () => [use("remove_watermark", { pages: [1, 3] })],
      () => [say("It is only on page 2 now.")],
    ]);
    await openInEditor(page);
    await start(page);
    // Page 1, whichever page is the current one.
    const look = () => page.evaluate(() => (document.querySelector('[data-page="1"] canvas.pdf-canvas, [data-page-slot="0"] canvas.pdf-canvas') as HTMLCanvasElement | null)?.toDataURL());
    const plain = await look();
    await ask(page, "add a watermark");
    await finished(page);
    await expect.poll(look).not.toBe(plain);
    const faint = await look();
    await ask(page, "only on page 2");
    await finished(page);
    await expect.poll(look).toBe(plain);
    expect((await pdfText((await downloadPdf(page)).bytes)).match(/happy/g)).toHaveLength(1);
    await page.getByRole("button", { name: "Undo these changes" }).last().click();
    await expect.poll(look).toBe(faint);
  });
});

test.describe("ask AI on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("works in a sheet that can be closed meanwhile", async ({ page }) => {
    await openInEditor(page);
    let release = () => {};
    const wait = new Promise<void>((r) => { release = r; });
    await playAi(page, [async () => { await wait; return [say("All good.")]; }]);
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
