import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";

import { DialogDocument } from "./dialog-document.mjs";
import { createEditor } from "../../web/editor.js";

const context = { member: "a@example.test", epoch: "e1" };
const entry = {
  id: 1,
  requestId: "r1",
  amount: 100,
  currency: "JPY",
  originalAmount: null,
  categoryId: 1,
  eventId: null,
  merchant: null,
  note: "",
  spentOn: "2027-01-20",
  version: 1,
  modified: false,
  createdByName: "A",
  deletedAt: null,
};
const next = (expense, fields) => ({ ...expense, version: expense.version + 1, modified: true, ...fields });
const deleted = { deletedAt: "2027-01-20T00:00:00Z" };
const ok = (body) => ({ status: 200, body });
const conflict = (expense) => ({
  status: 409,
  body: { error: { code: "version_conflict", message: "" }, expense },
});
const lost = { status: 0, body: null };
const unavailable = { status: 503, body: { error: { code: "unavailable", message: "" } } };

let calls; // {path, options, answer}, in the order sent
let success; // as on the page, one for all entries
let problems; // {text, dismiss} by entry
let rereads; // how often the list was found out of date
let refresh; // holds a reread in flight
let refunds; // the entries of which one was started
let page;
let editor;

const $ = (id) => document.getElementById(id);
const problem = (id = 1) => problems.get(id)?.text ?? null;
const status = () => $("editor-status").textContent;

const offered = () => $("editor-category").children.map(({ value }) => value);

async function open(expense) {
  editor.open(expense, context);
  mock.timers.tick(1000);
  await flush();
}

// A disabled or hidden button takes no tap.
async function tap(name) {
  const button = $(`editor-${name}`);

  if (!button.disabled && !button.hidden) {
    (name === "save" ? $("editor-form") : button).dispatchEvent(new Event(name === "save" ? "submit" : "click"));
  }
  await flush();
}

async function answer(index, reply) {
  calls[index].answer(reply);
  await flush();
}

async function discard() {
  await tap("close");
  assert.ok($("decision").open);
  mock.timers.tick(400);
  $("proceed").onclick();
  await flush();
  assert.equal($("editor").open, false);
}

async function forceClose() {
  $("editor").close();
  await flush();
}

async function saveAmount(amount, expense = entry) {
  await open(expense);
  $("editor-amount").value = amount;
  await tap("save");
}

async function saveAndLeave(amount, expense) {
  await saveAmount(amount, expense);
  await forceClose();
}

async function removeAndLeave(expense = entry) {
  await open(expense);
  await tap("remove");
  await forceClose();
}

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.document = new DialogDocument();
  calls = [];
  success = null;
  problems = new Map();
  rereads = 0;
  refresh = undefined;
  refunds = [];
  globalThis.Option = class {
    constructor(text, value, isDefault, isSelected) {
      Object.assign(this, { value, isSelected });
    }
  };
  // The browser tests cover the entry form behind the dialog.
  globalThis.MutationObserver = class {
    observe() {}
  };
  page = {
    me: { email: context.member },
    ledger: { startMonth: "2026-12", epoch: context.epoch, baseCurrency: "JPY" },
    categories: [{ id: 1, icon: "", name: "c" }],
    categoriesEpoch: context.epoch,
    memories: { events: new Map() },
    isStuck: false,
  };
  editor = createEditor({
    page,
    call: (path, _, options) =>
      new Promise((done) => {
        calls.push({ path, options, answer: done });
      }),
    label: ({ id, amount }) => `#${id} ¥${amount}`,
    onDone: ({ kind, expense, order }) => {
      if (order > (success?.order ?? 0)) {
        success = { text: `${kind} #${expense.id}`, id: expense.id, order };
      }
    },
    onOvertaken: ({ id }) => {
      if (success?.id === id) {
        success = null;
      }
    },
    onProblem: ({ id }, _, text, dismiss) => problems.set(id, { text, dismiss }),
    onStale: () => {
      rereads += 1;
      return refresh;
    },
    onRefund: (expense) => refunds.push(expense),
  });
  editor.observe(entry, context);
});

afterEach(() => mock.timers.reset());

test("an answer that arrives late leaves the dialog of another entry alone", async () => {
  const other = { ...entry, id: 2, requestId: "r2", amount: 800 };
  await saveAndLeave("500");
  await open(other);
  await answer(0, conflict(next(entry, { amount: 300 })));
  $("editor-note").value = "n";
  await tap("save");
  assert.equal(calls[1].path, "/api/expenses/2");
  assert.equal(JSON.parse(calls[1].options.body).amount, 800);
});

test("replacing the other member's change takes the separate button, after a moment", async () => {
  await open(entry);
  $("editor-note").value = "mine";
  await tap("save");
  await answer(0, conflict(next(entry, { amount: 300 })));

  for (const name of ["save", "remove", "confirm"]) {
    await tap(name);
  }
  assert.equal(calls.length, 1);

  mock.timers.tick(1000);
  await tap("save");
  assert.equal(calls.length, 1);
  await tap("confirm");
  assert.equal(JSON.parse(calls[1].options.body).version, 2);
});

test("saving the old content stops a change without an answer", async () => {
  await saveAndLeave("500");
  await open(entry);
  assert.match(status(), /还没有结果/);
  await tap("save");
  assert.equal(JSON.parse(calls[1].options.body).amount, 100);
});

test("saving the old content is sent even when the change was answered meanwhile", async () => {
  await saveAndLeave("500");
  await open(entry);
  await answer(0, ok(next(entry, { amount: 500 })));
  await tap("save");
  assert.equal(calls.length, 2);
  await answer(1, conflict(next(entry, { amount: 500 })));
  assert.match(status(), /刚被改过/);
});

test("the late answer to a change that this page has overtaken is no news", async () => {
  for (const [id, reply] of [
    [1, lost],
    [2, conflict(next({ ...entry, id: 2 }, deleted))],
  ]) {
    const start = calls.length;
    const mine = { ...entry, id };
    await saveAndLeave("500", mine);
    await open(mine);
    await tap("remove");
    await answer(start + 1, ok(next(mine, deleted)));
    await answer(start, reply);
    assert.equal(problem(id), null);
    assert.equal(success.text, `remove #${id}`);
  }
});

test("a refusal is reported when the other member has overtaken the change", async () => {
  await saveAndLeave("500");
  editor.observe(next(entry, { amount: 300 }), context);
  await answer(0, conflict(next(entry, { amount: 300 })));
  assert.match(problem(), /^没有保存/);
});

test("a retry that succeeds ends the doubt about the lost answer", async () => {
  await saveAmount("500");
  await answer(0, lost);
  await tap("save");
  await answer(1, conflict(next(entry, { amount: 500 })));
  assert.deepEqual([success.text, problem()], ["save #1", null]);

  await open(entry); // the list has not been read again
  assert.equal(status(), "这笔刚被改过。"); // no doubt left
  await tap("close");
  assert.deepEqual([success.text, problem()], ["save #1", null]);
});

for (const [status_, code] of [
  [503, "unavailable"],
  [400, "invalid_input"],
  [409, "member_mismatch"],
  [409, "ledger_restored"],
]) {
  test(`${code} after a lost answer does not deny the earlier send`, async () => {
    await saveAmount("500");
    await answer(0, lost);
    await tap("save");
    await answer(1, { status: status_, body: { error: { code, message: "" } } });
    assert.match(status(), /可能已经生效/);
    await discard();
    assert.match(problem(), /^没有收到结果/);
  });
}

test("a deletion that has been overtaken is not announced", async () => {
  const restored = next(next(entry, deleted), { deletedAt: null });
  await removeAndLeave();
  await open(entry);
  await tap("remove");
  await answer(1, conflict(restored));
  assert.match(status(), /刚被改过/);
  await answer(0, ok(next(entry, deleted)));
  assert.deepEqual([success, problem(), rereads], [null, null, 1]);
});

test("the opening delay cannot release a restore that appeared during it", async () => {
  editor.open(entry, context);
  mock.timers.tick(300);
  editor.observe(next(entry, deleted), context);
  mock.timers.tick(200); // the opening delay has ended, but the deletion is new
  await tap("restore");
  assert.equal(calls.length, 0);
  mock.timers.tick(1000);
  await tap("restore");
  assert.equal(calls[0].path, "/api/expenses/1/restore");
});

test("the second tap of a double tap on a row does nothing", async () => {
  editor.open(entry, context);
  await tap("remove");
  assert.equal(calls.length, 0);
  mock.timers.tick(1000);
  await tap("remove");
  assert.equal(calls[0].path, "/api/expenses/1?version=1");
});

test("undo runs at once and can be repeated at once", async () => {
  editor.restore(next(entry, deleted), context);
  await flush();
  assert.equal(calls[0].path, "/api/expenses/1/restore");
  assert.equal(calls[0].options.body, '{"version":2}');
  await answer(0, lost);
  await tap("restore");
  assert.equal(calls[1].path, "/api/expenses/1/restore");
});

test("a late success stands beside the doubt about a newer change", async () => {
  const second = next(entry, { amount: 300 });
  await saveAndLeave("300");
  editor.observe(second, context);
  await saveAmount("500", second);
  await answer(1, lost);
  await discard();
  const before = problem();
  assert.match(before, /^没有收到结果.*稍后才生效.*¥300/);
  await answer(0, ok(second));
  assert.deepEqual([success.text, problem()], ["save #1", before]);
});

test("a late conflict leaves the news of a newer change", async () => {
  await saveAndLeave("200");
  const others = next(entry, { amount: 300 });
  editor.observe(others, context);
  await open(others);
  await tap("remove");
  await answer(1, ok(next(others, deleted)));
  await answer(0, conflict(others));
  assert.deepEqual([success.text, problem()], ["remove #1", null]);
});

test("an answer between the closing of the dialog and its event is told outside", async () => {
  await saveAmount("200");
  $("editor").open = false; // the event has not come yet
  await answer(0, conflict(next(entry, { amount: 300 })));
  $("editor").dispatchEvent(new Event("close"));
  assert.match(problem(), /^没有保存：这笔刚被改过.*¥300/);
});

test("leaving during a change says at once that it has no result yet", async () => {
  await saveAndLeave("200");
  assert.match(problem(), /^没有收到结果.*稍后才生效/);
  editor.observe({ ...entry, version: 3 }, context);
  assert.doesNotMatch(problem(), /稍后才生效/, "the server now refuses the old version");
  await answer(0, ok(next(entry, { amount: 200 })));
  assert.deepEqual([success, problem()], [null, null], "an overtaken success still ends the warning");
});

test("a deletion and the refusal of a later change are both told in either order", async () => {
  for (const [id, first, second] of [
    [1, 0, 1],
    [2, 3, 2],
  ]) {
    const base = { ...entry, id };
    const gone = next(base, deleted);
    await removeAndLeave(base);
    await saveAndLeave("300", base);

    for (const index of [first, second]) {
      await answer(index, index % 2 === 0 ? ok(gone) : conflict(gone));
    }
    assert.equal(success.text, `remove #${id}`);
    assert.match(problem(id), /^没有保存：这笔刚被删除了/);
  }
});

test("a refusal is told although the deletion behind it is no news any more", async () => {
  const second = next(entry, deleted);
  await removeAndLeave();
  await saveAndLeave("300");
  editor.observe(next(second, { deletedAt: null }), context);
  await answer(0, ok(second));
  await answer(1, conflict(second));
  assert.equal(success, null);
  assert.match(problem(), /^没有保存/);
});

test("a lost change is refused once another one has replaced its version", async () => {
  // The answer is lost after the deletion is known, then before.
  await removeAndLeave();
  await saveAndLeave("300");
  await answer(0, ok(next(entry, deleted)));
  await answer(1, lost);
  assert.equal(success.text, "remove #1");
  assert.match(problem(), /^没有保存：这笔刚被删除了/);

  const other = { ...entry, id: 2 };
  await saveAndLeave("200", other);
  await saveAmount("300", other);
  await answer(3, lost);
  assert.match(status(), /可能已经保存/);
  await answer(2, ok(next(other, { amount: 200 })));
  assert.match(status(), /^没有保存：这笔刚被改过/);
  assert.equal($("editor-amount").value, "300", "what was typed is still there");
});

test("the same change sent twice succeeds as one", async () => {
  await saveAndLeave("300");
  await saveAmount("300");
  await answer(1, lost);
  await answer(0, ok(next(entry, { amount: 300 })));
  assert.deepEqual([$("editor").open, success.text, problem()], [false, "save #1", null]);
});

test("once every change is refused, nothing is said to be possible", async () => {
  // The later one in its dialog, then both outside, answered backwards.
  await saveAndLeave("300");
  await saveAmount("500");
  await answer(0, unavailable);
  assert.match(problem(), /^服务器暂时不可用.*另一次改动可能已经生效/);
  await answer(1, unavailable);
  await discard();
  assert.match(problem(), /^服务器暂时不可用，这次没有保存。（/);

  const other = { ...entry, id: 2 };
  await saveAndLeave("300", other);
  await saveAndLeave("500", other);
  await answer(3, unavailable);
  await answer(2, unavailable);
  assert.match(problem(2), /^服务器暂时不可用，这次没有保存。（/);
});

test("the dialog withdraws a doubt when the earlier change is refused", async () => {
  await saveAndLeave("300");
  await saveAmount("500");
  await answer(1, unavailable);
  assert.match(status(), /可能已经生效/);
  await answer(0, unavailable);
  assert.doesNotMatch(status(), /可能已经生效/);
});

test("a late conflict never takes the dialog back to an older version", async () => {
  const second = next(entry, deleted);
  await saveAmount("333");
  editor.observe(next(second, { deletedAt: null }), context);
  await answer(0, conflict(second));
  mock.timers.tick(1000);
  assert.match(status(), /^没有保存：这笔刚被改过/);
  assert.equal($("editor-amount").value, "333", "what was typed is still there");
  await tap("confirm");
  assert.equal(JSON.parse(calls[1].options.body).version, 3);

  // The other way round: deleted by now.
  const other = { ...entry, id: 2 };
  const changed = next(other, { amount: 700 });
  await forceClose();
  await saveAmount("333", other);
  editor.observe(next(changed, deleted), context);
  await answer(2, conflict(changed));
  assert.match(status(), /刚被删除/);
  assert.ok($("editor-confirm").hidden);
});

test("a success is not announced once a later version has been seen elsewhere", async () => {
  await saveAndLeave("300");
  const third = { ...next(next(entry), deleted) };
  assert.equal(editor.observe(third, context), third);
  assert.equal(editor.observe(entry, context), third);
  await answer(0, ok(next(entry, { amount: 300 })));
  assert.equal(success, null);
});

test("a later version ends the message of a success, and with it the undo", async () => {
  await open(entry);
  await tap("remove");
  await answer(0, ok(next(entry, deleted)));
  assert.equal(success.text, "remove #1");
  editor.observe({ ...entry, version: 4 }, context);
  assert.equal(success, null);
});

test("the late success of a change tapped earlier leaves the undo of another entry", async () => {
  await saveAndLeave("300");
  await open({ ...entry, id: 2 });
  await tap("remove");
  await answer(1, ok(next({ ...entry, id: 2 }, deleted)));
  await answer(0, ok(next(entry, { amount: 300 })));
  assert.deepEqual([success.text, problem()], ["remove #2", null]);
});

test("a dismissed warning comes back only with news", async () => {
  await saveAndLeave("300");
  problems.get(1).dismiss();
  assert.equal(problem(), null);
  await answer(0, lost);
  assert.equal(problem(), null);

  const other = { ...entry, id: 2 };
  await saveAndLeave("300", other);
  problems.get(2).dismiss();
  await answer(1, unavailable);
  assert.match(problem(2), /^服务器暂时不可用/);
});

test("an outdated row opens with the deletion the page knows of, and follows its undo", async () => {
  const second = next(entry, deleted);
  await open(second);
  await tap("restore");
  await forceClose();
  await open(entry);
  assert.match(status(), /刚被删除了/);
  assert.equal($("editor-remove").hidden, true);
  assert.equal($("editor-fields").hidden, true);
  await answer(0, ok(next(second, { deletedAt: null })));
  assert.match(status(), /已经恢复了/);
  assert.equal($("editor-remove").hidden, false);
  assert.deepEqual([success.text, problem()], ["restore #1", null]);
});

test("a deletion seen while a change is on its way shows once that has no answer", async () => {
  await open(entry);
  $("editor-note").value = "n";
  await tap("save");
  editor.observe(next(next(entry), deleted), context);
  assert.match(status(), /正在保存/);
  await answer(0, lost);
  assert.match(status(), /刚被删除了/);
  assert.equal($("editor-save").hidden, true);
  assert.equal($("editor-note").value, "n");
});

test("what a lost answer has saved is not called unsaved after a restore", async () => {
  await saveAmount("300");
  await answer(0, lost);
  const gone = next(next(entry, { amount: 300 }), deleted);
  editor.observe(gone, context);
  mock.timers.tick(1000);
  await tap("restore");
  await answer(1, ok(next(gone, { deletedAt: null })));
  assert.equal($("editor").open, false);
});

test("fields that hold an older version were not typed", async () => {
  await open(entry);
  await tap("remove");
  const second = next(entry, { amount: 700 });
  await answer(0, conflict(second));
  mock.timers.tick(1000);
  await tap("confirm");
  const gone = next(next(second, { amount: 900 }), deleted);
  await answer(1, conflict(gone));
  mock.timers.tick(1000);
  assert.equal($("editor-fields").hidden, true);
  await tap("restore");
  await answer(2, ok(next(gone, { deletedAt: null })));
  assert.equal($("editor").open, false);
});

test("a change under way in the dialog is told in the dialog only", async () => {
  await saveAmount("300");
  editor.observe(next(next(entry), { amount: 700 }), context); // the version between is not known
  assert.equal(problem(), null);
  await answer(0, lost);
  assert.equal(problem(), null);
  await discard();
  assert.match(problem(), /^没有收到结果/);
});

test("a change without an answer was refused if the next version is another", async () => {
  const other = next(entry, { amount: 700 });

  // Seen after the answer was lost, before it, and in the answer to another one.
  await saveAndLeave("300");
  await answer(0, lost);
  assert.match(problem(), /^没有收到结果/);
  editor.observe(other, context);
  assert.match(problem(), /^没有保存：这笔刚被改过/);

  const second = { ...entry, id: 2, requestId: "r2" };
  await saveAmount("300", second);
  editor.observe({ ...other, id: 2, requestId: "r2" }, context);
  await answer(1, lost);
  assert.match(status(), /^没有保存：这笔刚被改过/);
  assert.equal($("editor-confirm").textContent, "用我填的覆盖");
  await discard();
  assert.equal(problem(2), null);

  const third = { ...entry, id: 3, requestId: "r3" };
  await saveAmount("300", third);
  await answer(2, lost);
  await forceClose();
  await open(third);
  $("editor-note").value = "n";
  await tap("save");
  await answer(3, conflict({ ...other, id: 3, requestId: "r3" }));
  assert.match(status(), /^没有保存：这笔刚被改过，请核对现在的内容。$/);
});

test("a deletion learnt of elsewhere shows at once, and only a restore is offered", async () => {
  await saveAmount("300");
  await answer(0, conflict(next(entry, { amount: 700 })));
  assert.equal($("editor-confirm").hidden, false);
  const gone = next(next(entry, { amount: 700 }), deleted);
  editor.observe(gone, context);
  assert.match(status(), /刚被删除了/);
  assert.equal($("editor-confirm").hidden, true);
  assert.equal($("editor-save").hidden, true);
  assert.equal($("editor-restore").disabled, true); // for a moment
  mock.timers.tick(1000);

  // What was typed stays, and can be saved after the restore.
  assert.equal($("editor-fields").hidden, false);
  assert.equal($("editor-fields").disabled, true);
  await tap("restore");
  await answer(1, ok(next(gone, { deletedAt: null })));
  assert.equal($("editor").open, true);
  // The ¥700 of the other member was never replaced: that still takes its button.
  assert.match(status(), /已恢复。这笔在你修改期间被改过，现在是：#1 ¥700。你填的还没有保存/);
  assert.equal($("editor-amount").value, "300");
  await tap("confirm"); // the second half of a double tap
  assert.equal(calls.length, 2);
  mock.timers.tick(1000);
  await tap("save");
  assert.equal(calls.length, 2);
  await tap("confirm");
  assert.equal(JSON.parse(calls[2].options.body).version, 4);
  assert.equal(JSON.parse(calls[2].options.body).amount, 300);

  // Without anything typed it is the entry as it was deleted.
  await forceClose();
  const other = { ...entry, id: 2, requestId: "r2" };
  await open(other);
  editor.observe({ ...next(other, deleted), amount: 900 }, context);
  assert.equal($("editor-fields").hidden, true);
  assert.equal($("editor-amount").value, "900");
});

test("the late answer to a deletion takes nothing away that was typed since", async () => {
  await removeAndLeave();
  await open(entry);
  await tap("remove");
  await answer(1, lost);
  $("editor-note").value = "n";
  await answer(0, ok(next(entry, deleted)));
  assert.equal($("editor").open, true);
  assert.match(status(), /刚被删除了/);
  assert.equal($("editor-note").value, "n");
  assert.equal($("editor-fields").hidden, false);
  assert.equal(success.text, "remove #1");

  // Without it the dialog has nothing more to say.
  const other = { ...entry, id: 2, requestId: "r2" };
  await forceClose();
  await open(other);
  $("editor-note").value = "typed before";
  await tap("remove");
  await forceClose();
  await open(other);
  await tap("remove");
  await answer(3, lost);
  await answer(2, ok(next(other, deleted)));
  assert.equal($("editor").open, false);
});

test("an entry is refunded only as it is now, and in its own ledger", async () => {
  await open(entry);
  assert.equal($("editor-return").disabled, false);
  editor.observe(next(entry, { amount: 700 }), context);
  assert.equal($("editor-return").disabled, true);
  assert.equal(status(), "这笔刚被改过。");
  await tap("close");
  await open(entry); // the list still has the old one
  assert.equal($("editor-return").disabled, true);
  await tap("close");

  await open(next(entry, { amount: 700 }));
  page.ledger = { ...page.ledger, epoch: "e2" };
  await tap("return");
  assert.deepEqual(refunds, []);
  assert.match(status(), /账本恢复或重建过/);
  assert.equal($("editor-save").disabled, true);
  await tap("close");
  assert.ok(rereads > 0);

  editor.open(entry, { ...context, epoch: "e2" });
  mock.timers.tick(1000);
  await tap("return");
  assert.deepEqual(refunds, [entry]);
});

test("an entry of another ledger does not open, and leaves an open draft alone", async () => {
  const own = { ...context, epoch: "e2" };
  page.ledger = { ...page.ledger, epoch: "e2" };
  for (const act of [editor.open, editor.remove, editor.restore]) {
    act(entry, context);
    await flush();
    assert.equal($("editor").open, false);
    assert.match(problem(), /账本恢复或重建过.*#1 ¥100/);
    problems.get(1).dismiss();
    assert.equal(problem(), null);
  }

  editor.open({ ...entry, id: 2 }, own);
  mock.timers.tick(1000);
  $("editor-note").value = "draft";
  editor.remove(entry, context);
  await flush();
  assert.ok($("editor").open);
  assert.equal($("editor-note").value, "draft");
  assert.deepEqual(calls, []);
});

test("a receipt opens before the page has read any ledger, with its category alone", async () => {
  Object.assign(page, { ledger: null, categories: [], categoriesEpoch: undefined });
  await open(entry);
  assert.ok($("editor").open);
  assert.equal(problem(), null);
  assert.deepEqual(offered(), [1]);
});

test("while a ledger is being read, an entry opens only with the names of its own", async () => {
  page.ledger = null;
  editor.open(entry, { ...context, epoch: "e2" });
  assert.equal($("editor").open, false);
  assert.match(problem(), /账本恢复或重建过/);
  await open(entry);
  assert.ok($("editor").open);
});

test("a dialog filled again after a restore does not take the names of another ledger", async () => {
  page.categories = [{ id: 1, icon: "", name: "c" }, { id: 2, icon: "", name: "d" }];
  await open({ ...entry, ...deleted });
  assert.deepEqual(offered(), [1, 2]);
  Object.assign(page, { ledger: { ...page.ledger, epoch: "e2" }, categoriesEpoch: "e2" });
  editor.observe(next({ ...entry, ...deleted }, { deletedAt: null }), context);
  assert.equal($("editor-fields").hidden, false);
  assert.deepEqual(offered(), [1]);
});

test("a locked page keeps the draft and refuses even a direct form submission", async () => {
  await open(entry);
  $("editor-note").value = "draft";
  assert.equal($("editor-save").disabled, false);
  page.isStuck = true;
  editor.render();
  assert.equal($("editor-save").disabled, true);
  assert.equal($("editor-remove").disabled, true);
  $("editor-form").dispatchEvent(new Event("submit"));
  await flush();
  assert.equal(calls.length, 0);
  assert.ok($("editor").open);
  assert.equal($("editor-note").value, "draft");
  assert.match(status(), /重新加载/);
});

async function conflictWithNewCategory() {
  await open(entry);
  $("editor-note").value = "mine";
  await tap("save");
  await answer(0, conflict(next(entry, { categoryId: 17 })));
  assert.equal(rereads, 1);
  assert.equal($("editor-note").value, "mine");
  assert.equal($("editor-category").value, "1");
}

test("closing retries a reread that did not find the category in a conflict", async () => {
  await conflictWithNewCategory();
  await discard();
  assert.equal(rereads, 2);
});

test("finding the category during the reread needs no retry on close", async () => {
  const pending = Promise.withResolvers();
  refresh = pending.promise;
  await conflictWithNewCategory();
  page.categories.push({ id: 17, icon: "", name: "new" });
  pending.resolve();
  await flush();
  assert.equal($("editor-note").value, "mine");
  await discard();
  assert.equal(rereads, 1);
});

test("a reread for an unknown category leaves the next dialog alone", async () => {
  const pending = Promise.withResolvers();
  refresh = pending.promise;
  await conflictWithNewCategory();
  await forceClose();
  assert.equal(rereads, 2);
  await open({ ...entry, id: 2, requestId: "r2" });
  $("editor-note").value = "other draft";
  pending.resolve();
  await flush();
  assert.equal($("editor-note").value, "other draft");
  await discard();
  assert.equal(rereads, 2);
});

test("an event alone can be linked, changed and cleared without changing the day", async () => {
  const first = "62a92b01-aca3-452a-ac75-000000000001";
  const second = "62a92b01-aca3-452a-ac75-000000000002";
  for (const id of [first, second]) page.memories.events.set(id, { id, title: "Trip", startsOn: "2027-02-01" });
  await open(entry);
  const field = $("editor-event");
  assert.equal(field.value, "");
  assert.deepEqual(field.children.map(({ value }) => value), ["", first, second]);
  field.value = second;
  await tap("save");
  const linked = next(entry, { eventId: second });
  assert.equal(JSON.parse(calls[0].options.body).eventId, second);
  await answer(0, ok(linked));
  await open(linked);
  assert.equal(field.value, second);
  await tap("save");
  assert.equal(calls.length, 1, "saving an unchanged link does nothing");
  await open(linked);
  field.value = first;
  await tap("save");
  const changed = next(linked, { eventId: first });
  assert.equal(JSON.parse(calls[1].options.body).eventId, first);
  await answer(1, ok(changed));
  await open(changed);
  field.value = "";
  await tap("save");
  assert.ok(!("eventId" in JSON.parse(calls[2].options.body)));
  await answer(2, ok(next(changed, { eventId: null })));
  assert.equal($("editor").open, false);
});

test("a conflict differing only by event needs confirmation and keeps the selected link", async () => {
  const eventId = "62a92b01-aca3-452a-ac75-000000000001";
  const linked = { ...entry, eventId };
  await open(linked); // the page hasn't read this event yet
  assert.equal($("editor-event").value, eventId);
  $("editor-note").value = "n";
  await tap("save");
  assert.equal(JSON.parse(calls[0].options.body).eventId, eventId);
  await answer(0, conflict(next(linked, { note: "n", eventId: null })));
  assert.equal(success, null);
  assert.equal($("editor-confirm").hidden, false);
  mock.timers.tick(1000);
  await tap("confirm");
  const replacement = JSON.parse(calls[1].options.body);
  assert.deepEqual([replacement.version, replacement.eventId], [2, eventId]);
});

test("another ledger with the same event does not let a conflict drop it unnamed", async () => {
  const eventId = "62a92b01-aca3-452a-ac75-000000000001";
  const events = new Map([[eventId, { id: eventId, title: "Trip", startsOn: "2027-02-01" }]]);
  await open(entry);
  $("editor-note").value = "mine";
  const { ledger } = page;
  Object.assign(page, { ledger: { ...ledger, epoch: "e2" }, categoriesEpoch: "e2", memories: { events } });
  await tap("save"); // its own ledger is back, which this page has not read
  await answer(0, conflict(next(entry, { eventId })));
  assert.equal(rereads, 1, "its names are still to be read");
  mock.timers.tick(1000);
  assert.equal($("editor-confirm").hidden, false);
  assert.ok($("editor-confirm").disabled);
  assert.ok($("editor-summary").textContent.includes(eventId));

  Object.assign(page, { ledger, categoriesEpoch: context.epoch, memories: { events } });
  editor.render();
  assert.deepEqual($("editor-event").children.map(({ value }) => value), ["", eventId]);
  await tap("confirm");
  const { version, note, eventId: kept } = JSON.parse(calls[1].options.body);
  assert.deepEqual([version, note, kept], [2, "mine", undefined], "dropped once it is named");
});

test("an open dialog offers a new category, and is left alone when a refresh brings no other names", async () => {
  page.categories.push({ id: 2, icon: "", name: "d" });
  await open(entry);
  const field = $("editor-category");
  field.value = "2";
  const shown = field.children;
  page.categories = structuredClone(page.categories);
  editor.render();
  assert.equal(field.children, shown, "a rebuilt field would close its open list");

  page.categories = [...page.categories, { id: 3, icon: "", name: "new" }];
  editor.render();
  assert.deepEqual(offered().map(Number), [1, 2, 3]);
  assert.equal(field.value, "2");

  Object.assign(page, { ledger: { ...page.ledger, epoch: "e2" }, categoriesEpoch: "e2", categories: [{ id: 2, icon: "", name: "other" }] });
  editor.render();
  assert.deepEqual(offered().map(Number), [1, 2, 3], "another ledger has no names for this entry");
});

test("a category the page has not read stays as it is", async () => {
  const moved = { ...entry, categoryId: 17 };
  await open(moved);
  assert.equal($("editor-category").value, "17");
  $("editor-note").value = "n";
  await tap("save");
  assert.equal(JSON.parse(calls[0].options.body).categoryId, 17);
});

test("the dialog stops expecting a lost change once a later version is seen", async () => {
  await saveAndLeave("300");
  await open(entry);
  assert.match(status(), /稍后才生效/);
  editor.observe(next(entry, { amount: 700 }), context);
  assert.equal(status(), "这笔刚被改过。");
});

test("a lost change is forgotten once a later one is in the ledger", async () => {
  const second = next(entry, { amount: 700 });
  await saveAndLeave("300");
  await answer(0, lost);
  editor.observe(second, context);
  await open(second);
  await tap("remove");
  await answer(1, ok(next(second, deleted)));
  await open(next(second, deleted));
  await tap("restore");
  await forceClose();
  await answer(2, unavailable);
  assert.match(problem(), /^服务器暂时不可用，这次没有保存。（/);
});

test("the success of the same change leaves a dialog that has been edited since", async () => {
  await saveAndLeave("300");
  await saveAmount("300");
  await answer(1, lost);
  $("editor-note").value = "typed since";
  await answer(0, ok(next(entry, { amount: 300 })));
  mock.timers.tick(1000);
  assert.ok($("editor").open);
  assert.equal($("editor-note").value, "typed since");
  assert.match(status(), /^没有保存：这笔刚被改过/);
  await tap("confirm");
  const { version, note } = JSON.parse(calls[2].options.body);
  assert.deepEqual([version, note], [2, "typed since"]);
});

test("a repeated change is not refused when the first one is in the ledger", async () => {
  await saveAndLeave("300");
  await saveAndLeave("300");
  await answer(1, lost);
  const second = next(entry, { amount: 300 });
  editor.observe(next(second, { note: "B" }), context);
  await answer(0, ok(second));
  assert.deepEqual([success, problem()], [null, null]);
});

test("deleting once more from an outdated row is no repetition of the first deletion", async () => {
  await open(entry);
  await tap("remove");
  await answer(0, ok(next(entry, deleted)));
  editor.observe(next(next(entry, deleted), { deletedAt: null }), context);
  await removeAndLeave();
  await answer(1, lost);
  assert.match(problem(), /^没有保存/);
});

test("a lost change that is refused while its dialog closes is told outside", async () => {
  await saveAndLeave("300");
  await saveAmount("500");
  await answer(1, lost);
  $("editor").open = false; // the event has not come yet
  await answer(0, ok(next(entry, { amount: 300 })));
  $("editor").dispatchEvent(new Event("close"));
  assert.equal(success.text, "save #1");
  assert.match(problem(), /^没有保存：这笔刚被改过/);
});

test("a refusal read in the dialog is not repeated outside for the changes before it", async () => {
  await saveAndLeave("300");
  await open(entry);

  for (const amount of ["500", "600"]) {
    $("editor-amount").value = amount;
    await tap("save");
    await answer(calls.length - 1, lost);
  }
  await answer(0, ok(next(entry, { amount: 300 })));
  assert.match(status(), /^没有保存：这笔刚被改过/);
  await discard();
  assert.equal(problem(), null);
});
