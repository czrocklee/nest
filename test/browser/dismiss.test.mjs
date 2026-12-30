import assert from "node:assert/strict";
import { test } from "node:test";

import { addAdjustment } from "./gateway.mjs";
import { start } from "./harness.mjs";

async function tapBackdrop(page, dialog, behind) {
  const [x, y] = await page.until((dialog, behind) => {
    const sheet = document.getElementById(dialog);
    const box = document.getElementById(behind).getBoundingClientRect();
    const y = Math.round(box.y + box.height / 2);
    return sheet.open && y < sheet.getBoundingClientRect().top && [Math.round(box.x + box.width / 2), y];
  }, dialog, behind);
  await page.tapAt(x, y);
  await page.until((id, x, y) => document.getElementById(id).contains(document.elementFromPoint(x, y)), behind, x, y);
}

test("tapping the backdrop over the balance closes the breakdown without reopening it", async (t) => {
  const { page } = await start(t);
  await page.look();
  await page.tap("#hero");
  await tapBackdrop(page, "breakdown", "hero");
});

test("tapping the menu backdrop over a digit leaves the amount alone", async (t) => {
  const { page } = await start(t);
  await page.resize(390, 900);
  await page.type("42");
  await page.tap("#show-menu");
  await tapBackdrop(page, "menu", "key-1");
  assert.equal(await page.amount(), "¥42");
});

async function pull(page, selector, distance) {
  const [x, y] = await page.run((selector) => {
    const box = document.querySelector(selector).getBoundingClientRect();
    return [Math.round(box.x + box.width / 2), Math.round(box.y + 12)];
  }, selector);
  await page.dragFrom(x, y, 0, distance);
}

test("only a long pull from the handle dismisses the breakdown", async (t) => {
  const { page } = await start(t);
  await page.look();
  await page.tap("#hero");
  const isOpen = () => document.getElementById("breakdown").open;
  await page.until(isOpen);
  await pull(page, "#sum", 100);
  assert.ok(await page.run(isOpen));
  await pull(page, "#breakdown", 35);
  assert.ok(await page.run(isOpen));
  await pull(page, "#breakdown", 100);
  await page.until(() => !document.getElementById("breakdown").open);
});

// The prompt can be open before the next layout places it beside ×. A tap
// at its initial coordinates can hit the backdrop instead of Keep editing.
async function placedDiscard(page, dialog) {
  await page.until((dialog) => {
    const box = (id) => document.getElementById(id).getBoundingClientRect();
    const close = box(`${dialog}-close`);
    const prompt = box("decision");
    return prompt.top >= close.bottom && prompt.top <= close.bottom + 16 &&
      Math.abs(prompt.right - close.right) <= 16 && prompt.left >= 0 && prompt.bottom <= innerHeight &&
      box("proceed").right <= box("decline").left && box("decline").right >= close.left;
  }, dialog);
}

test("dismissing a discard question keeps the edit, whichever gesture opened it", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(1280);
  await page.open();
  await page.openEntry("¥1,280");
  await page.fill({ note: "lunch" });
  await page.tapAt(100, 5);
  await page.shows("decision-title", "放弃未保存的修改");
  await page.tapAt(100, 5);
  await page.until(() => document.getElementById("editor").open && !document.getElementById("editor").inert && !document.getElementById("decision").open);
  await pull(page, "#editor-title", 90);
  await placedDiscard(page, "editor");
  await page.tap("#decline", "继续编辑");
  await page.until(() => !document.getElementById("decision").open);
  assert.equal(await page.value("editor-note"), "lunch");
  await page.pressEscape();
  await page.confirmDiscard();
  await page.closed();
  assert.equal(app.entries()[0].note, "");
  assert.equal(app.audits("update"), 0);
});

for (const language of ["zh", "en"]) {
  test(`the ${language} discard prompt fits next to ×, with keep editing under the thumb`, async (t) => {
    const { app, page } = await start(t, { isOpen: false });
    app.record(120);
    await page.preload(`() => Object.defineProperty(Navigator.prototype, "languages", { get: () => ["${language}"] })`);
    await page.resize(390, 844);
    await page.open();
    await page.openEntry("¥120");
    await page.fill({ note: "coffee" });
    await page.tap("#editor-close");
    await page.shows("decision-title", language === "zh" ? "放弃未保存的修改" : "Discard");
    for (const [width, height] of [[390, 844], [320, 640]]) {
      await page.resize(width, height);
      await placedDiscard(page, "editor");
      const wrapped = await page.run(() => {
        const range = document.createRange();
        return ["decision-title", "proceed", "decline"].filter((id) => {
          const field = document.getElementById(id);
          range.selectNodeContents(field);
          return range.getClientRects().length !== 1 || field.scrollWidth > field.clientWidth;
        });
      });
      assert.deepEqual(wrapped, [], `the question and each action fit on one line at ${width}px`);
    }
    await page.tap("#decline");
    assert.equal(await page.value("editor-note"), "coffee");
  });
}

test("a reverted edit closes without a prompt, but a pending write takes no dismissal", async (t) => {
  const { gateway, page } = await start(t);
  await page.openAdjustment();
  await page.tap(".ways label", "拿出去");
  await page.pressEscape();
  await placedDiscard(page, "adjustment");
  await page.tap("#decline", "继续编辑");
  await page.tap(".ways label", "放进来");
  await page.tapAt(110, 6);
  await page.until(() => !document.getElementById("adjustment").open);

  await page.openAdjustment();
  await page.setAdjustment({ amount: "500", reason: "bonus" });
  const held = gateway.hold(addAdjustment);
  await page.tapAdjustment("添加");
  await held.arrived;
  assert.ok(await page.run(() => document.getElementById("adjustment-close").disabled));
  await page.pressEscape();
  await page.tapAt(110, 6);
  await pull(page, "#adjustment", 90);
  assert.deepEqual(await page.run(() => [...document.querySelectorAll("dialog[open]")].map((sheet) => sheet.id)), ["adjustment"]);
  await held.release();
  await page.listed("+¥500");
  assert.equal(gateway.sent(addAdjustment).length, 1);
});
