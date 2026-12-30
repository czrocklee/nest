// The dialogs that change the settings of the ledger, with answers that cross each other, other
// dialogs and other tabs. The browser tests cover what is seen and tapped.

import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";

import { DialogDocument } from "./dialog-document.mjs";
import { createAdjustment } from "../../web/adjustment.js";
import { createBudget } from "../../web/budget.js";
import { createCatalog } from "../../web/catalog.js";
import { MemoryStore } from "../../web/pending.js";

const store = new MemoryStore(); // shared by the tabs, and kept across a reload
const saved = store.entries;
const inDoubt = () => [...saved.values()].flatMap(({ attempts }) => attempts);

const $ = (id) => document.getElementById(id);

// One dialog on a page of its own.
class Tab {
  document = new DialogDocument();
  calls = []; // {path, body, answer}, in the order sent
  told = new Map(); // {text, isProblem} by topic
  page = { me: { email: "a@example.test" }, ledger: { epoch: "e1", startMonth: "2026-10" }, isStuck: false };

  constructor(id, create) {
    this.id = id;
    globalThis.document = this.document;
    this.dialog = create({
      page: this.page,
      store,
      call: (path, _, { body } = {}) =>
        new Promise((done) => this.calls.push({ path, body: body && JSON.parse(body), answer: done })),
      onResult: (topic, text, isProblem) =>
        text === "" ? this.told.delete(topic) : this.told.set(topic, { text, isProblem }),
      onStale() {},
      signIn() {},
    });
  }

  act(step) {
    globalThis.document = this.document;
    step();
    return flush();
  }

  // The browser may close it at any moment.
  close = () => this.act(() => $(this.id).close());

  async open(target) {
    this.told.clear(); // as the page does
    await this.act(() => this.dialog.open(target));
    mock.timers.tick(1000);
  }

  type = (fields) =>
    this.act(() => {
      for (const [name, value] of Object.entries(fields)) {
        $(`${this.id}-${name}`).value = value;
      }
      $(`${this.id}-fields`).dispatchEvent(new Event("input"));
    });

  submit = () =>
    this.act(() => {
      assert.equal($(`${this.id}-submit`).disabled, false, "the button takes no tap");
      $(`${this.id}-form`).dispatchEvent(new Event("submit"));
    });

  async answer(index, reply) {
    await this.act(() => this.calls[index].answer(reply));
    mock.timers.tick(1000);
  }

  // A list read now, in the ledger of the page, or one read earlier.
  observe = (items, read = { epoch: this.page.ledger.epoch, attempts: inDoubt() }) =>
    this.act(() => this.dialog.observe(items, read));

  status = () => this.document.elements.get(`${this.id}-status`).textContent;

  value = (name) => this.document.elements.get(`${this.id}-${name}`).value;

  texts = () => [...this.told.values()].map(({ text, isProblem }) => `${isProblem ? "! " : ""}${text}`);
}

const ok = (body, status = 200) => ({ status, body });
const refused = (status, code, body = {}) => ({ status, body: { error: { code, message: code }, ...body } });
const lost = { status: 0, body: null };
const unavailable = refused(503, "unavailable");

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout"] });
  saved.clear();
});

// ---------------------------------------------------------------- adjustments

const kDay = "2026-12-01";

// The adjustment that a call asked to add.
const added = ({ body }, fields) => ({
  id: 1, ...body, version: 1, deletedAt: null, createdBy: "a@example.test", ...fields,
});

async function sendAdjustment(it, amount) {
  await it.open();
  await it.type({ amount, reason: "r", date: kDay });
  await it.submit();
}

test("a list tells an adjustment as it is, not as it was sent last", async () => {
  for (const [reply, text] of [
    [lost, `! 调整已经加上了，但和你填的不一样：r +¥5,000。现在是“${kDay} r +¥500”`],
    [unavailable, "调整已加上：r +¥500"], // the correction is known to be refused
  ]) {
    const it = new Tab("adjustment", createAdjustment);
    await sendAdjustment(it, "500");
    const stored = added(it.calls[0]);
    await it.answer(0, lost);
    await it.type({ amount: "5000" });
    await it.submit();
    assert.equal(it.calls[1].body.requestId, stored.requestId);
    await it.answer(1, reply);
    await it.close();
    await it.observe([stored]);
    assert.deepEqual(it.texts(), [text]);
    assert.deepEqual(inDoubt(), []);
  }
});

test("no answer changes what the list has shown, or tells it again", async () => {
  for (const reply of [() => lost, () => unavailable, (call) => ok(added(call))]) {
    saved.clear();
    const it = new Tab("adjustment", createAdjustment);
    await sendAdjustment(it, "500");
    await it.close();
    await it.observe([added(it.calls[0])]);
    assert.deepEqual(it.texts(), ["调整已加上：r +¥500"]);
    it.told.clear(); // dismissed
    await it.answer(0, reply(it.calls[0]));
    assert.deepEqual(it.texts(), []);
  }
});

test("once one content is stored under a request, another was not", async () => {
  for (const reply of [lost, unavailable]) {
    const it = new Tab("adjustment", createAdjustment);
    await sendAdjustment(it, "500");
    await it.close();
    await sendAdjustment(it, "700");
    assert.equal(it.calls[1].body.requestId, it.calls[0].body.requestId);
    await it.close();
    // The answer to the first send does not hide that the member asked for more.
    await it.answer(0, ok(added(it.calls[0])));
    assert.deepEqual(it.texts(), [`! 调整已经加上了，但和你填的不一样：r +¥700。现在是“${kDay} r +¥500”`]);
    await it.answer(1, reply);
    assert.deepEqual(it.texts(), [`! 调整已经加上了，但和你填的不一样：r +¥700。现在是“${kDay} r +¥500”`]);
    await it.open();
    assert.equal(it.value("amount"), ""); // nothing is left in doubt
  }
});

test("a refusal takes back only its own send, whichever tab and page sent the others", async () => {
  const one = new Tab("adjustment", createAdjustment);
  const two = new Tab("adjustment", createAdjustment);
  await sendAdjustment(one, "500");
  await two.open();
  assert.equal(two.value("amount"), "500");
  await two.submit();
  const { requestId } = one.calls[0].body;
  assert.equal(two.calls[0].body.requestId, requestId);
  await two.answer(0, lost);
  await one.answer(0, refused(409, "member_mismatch"));
  assert.match(one.status(), /不知道上次有没有保存/); // that of the other tab
  await two.close();
  await two.open();
  assert.match(two.status(), /可能已经加上/);
  await two.close();

  // After a reload too.
  const three = new Tab("adjustment", createAdjustment);
  await three.open();
  await three.submit();
  assert.equal(three.calls[0].body.requestId, requestId);
  await three.answer(0, unavailable);
  await three.close();
  await three.open();
  assert.equal(three.value("amount"), "500");
  await three.submit();
  await three.answer(1, ok(added(three.calls[1])));
  assert.deepEqual(three.texts(), ["调整已加上：r +¥500"]);
  await two.open();
  assert.equal(two.value("amount"), "");
});

test("an adjustment settled in another tab is not promised to be offered again", async () => {
  const one = new Tab("adjustment", createAdjustment);
  const two = new Tab("adjustment", createAdjustment);
  await sendAdjustment(one, "500");
  await one.close();
  await two.observe([added(one.calls[0])]);
  await one.answer(0, lost);
  assert.deepEqual(one.texts(), ["! 没有收到结果，这笔调整可能已经加上了：r +¥500。请在列表里核对"]);
});

test("every send refused leaves nothing behind", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  await it.answer(0, unavailable);
  assert.deepEqual(it.texts(), ["! 调整没有加上：r +¥500"]);
  assert.deepEqual(inDoubt(), []);
  await it.open();
  assert.equal(it.value("amount"), "");
});

test("an adjustment added and deleted since is told as it was", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  await sendAdjustment(it, "5000");
  await it.close();
  const adjustment = added(it.calls[0], { version: 2, deletedAt: "t" });
  const conflict = refused(409, "request_id_conflict", { adjustment });
  await it.answer(1, conflict);
  assert.deepEqual(it.texts(), [
    `! 调整已经加上了，但和你填的不一样：r +¥5,000。加上的是“${kDay} r +¥500”，后来被删除了`,
  ]);

  const other = new Tab("adjustment", createAdjustment);
  await sendAdjustment(other, "500");
  await other.close();
  await other.answer(0, refused(409, "request_id_conflict", { adjustment: { ...adjustment, ...other.calls[0].body } }));
  assert.deepEqual(other.texts(), ["! 调整加上之后被删除了：r +¥500"]);
});

test("a refusal does not deny what another tab has seen in the ledger", async () => {
  // The other tab got the answer, while this dialog was gone.
  const one = new Tab("adjustment", createAdjustment);
  const two = new Tab("adjustment", createAdjustment);
  await sendAdjustment(one, "500");
  await two.open();
  await two.submit();
  await two.close();
  await one.answer(0, ok(added(one.calls[0])));
  await two.answer(0, unavailable);
  assert.deepEqual(two.texts(), ["! 没有收到结果，这笔调整可能已经加上了：r +¥500。请在列表里核对"]);

  // It read the list, while this dialog stood open.
  await sendAdjustment(one, "700");
  await one.answer(1, lost);
  await two.observe([added(one.calls[1])]);
  await one.submit();
  await one.answer(2, unavailable);
  assert.match(one.status(), /不知道上次有没有保存/);
  await one.submit();
  assert.equal(one.calls[3].body.requestId, one.calls[1].body.requestId);
  await one.answer(3, ok(added(one.calls[1])));
  assert.deepEqual(one.texts(), ["调整已加上：r +¥700"]);
});

test("an adjustment that was to be confirmed here is told as added when another tab knows", async () => {
  const one = new Tab("adjustment", createAdjustment);
  const two = new Tab("adjustment", createAdjustment);
  await sendAdjustment(one, "500");
  await one.close();
  await one.answer(0, lost);
  assert.match(one.texts().join(), /请在月览里点“调整余额”核对$/);
  await two.observe([added(one.calls[0])]);
  await one.open();
  assert.deepEqual([one.value("amount"), one.status()], ["", "上次那笔已经在账本里了，请在列表里核对"]);
  await one.close();
  await one.open();
  assert.equal(one.status(), "");
});

test("a second tab can confirm a forced-closed addition before the first reply arrives", async () => {
  const one = new Tab("adjustment", createAdjustment);
  const two = new Tab("adjustment", createAdjustment);
  await sendAdjustment(one, "500");
  await one.close();
  const original = added(one.calls[0]);
  await two.observe([original]);
  assert.deepEqual(inDoubt(), []);
  await one.open();
  assert.deepEqual([one.value("amount"), one.status()], ["", "上次那笔已经在账本里了，请在列表里核对"]);
  await one.answer(0, ok(original));
  assert.equal(one.calls.length, 1);
});

test("another tab can settle an adjustment while its unanswered draft is open again", async () => {
  const one = new Tab("adjustment", createAdjustment);
  const two = new Tab("adjustment", createAdjustment);
  await sendAdjustment(one, "500");
  await one.answer(0, lost);
  await one.close();
  await one.open();
  assert.equal(one.value("amount"), "500");
  await two.observe([added(one.calls[0])]);
  await one.close();
  await one.open();
  assert.deepEqual([one.value("amount"), one.status()], ["", "上次那笔已经在账本里了，请在列表里核对"]);
  await one.close();
  await one.open();
  assert.equal(one.status(), "");
});

test("the list also settles an unanswered addition that another tab has seen", async () => {
  const one = new Tab("adjustment", createAdjustment);
  const two = new Tab("adjustment", createAdjustment);
  await sendAdjustment(one, "500");
  await one.close();
  await one.answer(0, lost);
  const list = [added(one.calls[0])];
  await two.observe(list);
  assert.deepEqual(inDoubt(), []);
  await one.observe(list, { epoch: "e1", attempts: await one.dialog.pending() });
  assert.deepEqual(one.texts(), ["调整已加上：r +¥500"]);
});

test("a review in another tab is not proof of an addition", async () => {
  const one = new Tab("adjustment", createAdjustment);
  const two = new Tab("adjustment", createAdjustment);
  await sendAdjustment(one, "500");
  await one.close();
  await one.answer(0, lost);
  two.page.ledger.epoch = "e2";
  await two.observe([]);
  await one.open();
  assert.match(one.status(), /账本恢复或重建过.*核对/);
  assert.equal($("adjustment-submit").disabled, true);
});

test("a replacement containing the open draft's ID requires review on reopening", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.answer(0, lost);
  await it.close();
  await it.open();
  assert.equal(it.value("amount"), "500");
  it.page.ledger.epoch = "e2";
  await it.observe([added(it.calls[0])]);
  assert.deepEqual(inDoubt(), []);
  await it.close();
  await it.open();
  assert.match(it.status(), /账本恢复或重建过.*核对/);
  assert.ok($("adjustment-submit").disabled);
});

test("a list compares the amount with the correction made while it was read", async () => {
  const one = new Tab("adjustment", createAdjustment);
  const two = new Tab("adjustment", createAdjustment);
  await sendAdjustment(one, "500");
  await one.answer(0, lost);
  await one.close();
  const read = { epoch: "e1", attempts: await one.dialog.pending() };
  await sendAdjustment(two, "700");
  await two.answer(0, lost);
  await one.observe([added(one.calls[0])], read);
  assert.match(one.texts().join(), /^! .*不一样.*¥700.*现在是.*¥500/);
  assert.deepEqual(inDoubt(), []);
});

test("losing a retry of an already settled adjustment does not reopen it", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  await it.open();
  await it.answer(0, ok(added(it.calls[0])));
  await it.submit();
  await it.answer(1, lost);
  assert.deepEqual(inDoubt(), []);
  await it.open();
  assert.equal(it.value("amount"), "");
});

test("a list started before an addition was confirmed still reports a later change", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  const read = { epoch: "e1", attempts: await it.dialog.pending() };
  const original = added(it.calls[0]);
  await it.answer(0, ok(original));
  await it.observe([{ ...original, amount: 700, version: 2 }], read);
  assert.deepEqual(it.texts(), [`! 调整已经加上了，但和你填的不一样：r +¥500。现在是“${kDay} r +¥700”`]);
});

test("after reopening, the first adjustment reply reports the newer list value just once", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  await it.open();
  const original = added(it.calls[0]);
  await it.observe([{ ...original, amount: 700, version: 2 }]);
  await it.observe([original]);
  assert.deepEqual(it.texts(), []);
  await it.answer(0, ok(original));
  assert.deepEqual(it.texts(), [`! 调整已经加上了，但和你填的不一样：r +¥500。现在是“${kDay} r +¥700”`]);
  await it.submit();
  await it.answer(1, lost);
  assert.match(it.status(), /上次填的已经加上了，现在是“.* r \+¥700”/);
  assert.deepEqual(it.texts(), []);
});

test("a list seen before losing the first answer settles the addition", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.observe([added(it.calls[0], { amount: 700, version: 2 })]);
  await it.answer(0, lost);
  assert.match(it.status(), /上次填的已经加上了，现在是“.* r \+¥700”/);
  assert.deepEqual(inDoubt(), []);
});

test("neither an older list nor a late success overwrites a known addition's newer version", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  await it.open();
  const original = added(it.calls[0]);
  await it.answer(0, ok(original));
  await it.submit();
  assert.deepEqual(inDoubt(), []);
  await it.observe([{ ...original, amount: 700, version: 2 }]);
  await it.observe([original]);
  await it.answer(1, ok(original));
  assert.match(it.status(), /上次填的已经加上了，现在是“.* r \+¥700”/);
  assert.deepEqual(it.texts(), []);
});

test("what is told of an addition is told once", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  await sendAdjustment(it, "700");
  await it.close();
  await it.observe([added(it.calls[0])]);
  assert.match(it.texts().join(), /^! 调整已经加上了，但和你填的不一样：r \+¥700/);
  it.told.clear(); // dismissed
  await it.answer(1, refused(409, "request_id_conflict", { adjustment: added(it.calls[0]) }));
  await it.answer(0, ok(added(it.calls[0])));
  assert.deepEqual(it.texts(), []);
});

test("the last of several contents in doubt is offered again", async (t) => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.answer(0, lost);
  t.mock.method(Date, "now", () => Date.parse("2000-01-01")); // clock corrected backwards
  await it.type({ amount: "700" });
  await it.submit();
  await it.answer(1, lost);
  await it.close();
  await it.open();
  assert.equal(it.value("amount"), "700");
});

test("a list leaves an addition to the dialog that shows it, until that is closed", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.answer(0, lost);
  await it.observe([added(it.calls[0])]);
  assert.deepEqual(it.texts(), []);
  await it.close();
  await it.observe([added(it.calls[0])]);
  assert.deepEqual(it.texts(), ["调整已加上：r +¥500"]);
});

const kCheck = "! 账本恢复或重建过：r +¥500。请在列表里核对";

test("an addition in doubt is told, not offered, once its ledger is replaced", async () => {
  // The answer comes after that.
  for (const reply of [lost, unavailable]) {
    saved.clear();
    const it = new Tab("adjustment", createAdjustment);
    await sendAdjustment(it, "500");
    await it.answer(0, lost);
    await it.submit();
    await it.close();
    it.page.ledger = { ...it.page.ledger, epoch: "e2" };
    await it.answer(1, reply);
    assert.deepEqual(it.texts(), [kCheck]);
    assert.deepEqual(inDoubt(), []);
  }

  // It came before, and the page has said to open the dialog again.
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  await it.answer(0, lost);
  assert.match(it.texts().join(), /请在月览里点“调整余额”核对$/);
  it.page.ledger = { ...it.page.ledger, epoch: "e2" };
  await it.observe([]);
  assert.deepEqual(it.texts(), [kCheck]);
  assert.deepEqual(inDoubt(), []);
  await it.open();
  assert.equal(it.value("amount"), "");
});

test("a late refusal cannot contradict the review of a restored snapshot", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.answer(0, lost);
  await it.submit();
  await it.close();
  it.page.ledger.epoch = "e2";
  await it.observe([added(it.calls[0])]);
  assert.deepEqual(it.texts(), [kCheck]);
  await it.answer(1, refused(409, "ledger_restored"));
  assert.deepEqual(it.texts(), [kCheck]);
});

test("a later deletion supersedes a success even after both openings have ended", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  await sendAdjustment(it, "500");
  await it.close();
  await it.answer(0, ok(added(it.calls[0])));
  assert.deepEqual(it.texts(), ["调整已加上：r +¥500"]);
  const deleted = added(it.calls[0], { version: 2, deletedAt: "t" });
  await it.answer(1, refused(409, "request_id_conflict", { adjustment: deleted }));
  assert.deepEqual(it.texts(), ["! 调整加上之后被删除了：r +¥500"]);
});

test("a matching adjustment of another member cannot be claimed", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  const adjustment = added(it.calls[0], { createdBy: "b@example.test" });
  await it.answer(0, refused(409, "request_id_conflict", { adjustment }));
  assert.match(it.status(), /另一位成员/);
  assert.equal($("adjustment-submit").disabled, true);
  assert.deepEqual(it.texts(), []);
});

test("while the page has no ledger, an addition stays in doubt", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  const { ledger } = it.page;
  it.page.ledger = null;
  await it.answer(0, lost);
  it.page.ledger = ledger;
  await it.observe([]);
  await it.open();
  assert.equal(it.value("amount"), "500");
});

test("a change once saved is not denied by a later refusal", async () => {
  const before = { id: 1, requestId: "q", amount: 500, reason: "r", madeOn: kDay, version: 1, deletedAt: null };
  const it = new Tab("adjustment", createAdjustment);

  for (const index of [0, 1, 2]) {
    await it.open(before);
    await it.type({ amount: "600" });
    await it.submit();
    await it.close();
    assert.equal(it.calls.length, index + 1);
  }
  await it.answer(0, ok({ ...before, amount: 600, version: 2 }));
  const adjustment = { ...before, amount: 700, version: 3 };
  await it.answer(1, refused(409, "version_conflict", { adjustment }));
  await it.answer(2, unavailable);
  assert.deepEqual(it.texts(), ["调整已保存：r +¥600"]);
});

test("a dialog cannot send its previous contents while the storage is being read", async (t) => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.answer(0, ok(added(it.calls[0])));
  const read = Promise.withResolvers();
  t.mock.method(store, "update", () => read.promise);
  await it.open();
  assert.equal($("adjustment-submit").disabled, true);
  await it.close();
  read.resolve(null);
});

test("a new ledger arriving during an addition read cannot supply the form's context", async () => {
  for (const [id, create] of [["adjustment", createAdjustment], ["catalog", createCatalog]]) {
    const it = new Tab(id, create);
    await it.act(() => {
      it.dialog.open();
      it.page.ledger = { epoch: "e2", startMonth: "2026-11" };
    });
    assert.match(it.status(), /账本恢复或重建过/);
    assert.ok($(`${id}-fields`).disabled);
    assert.equal(it.calls.length, 0);
  }
});

test("an addition is not offered as new while the storage cannot be read", async (t) => {
  const one = new Tab("adjustment", createAdjustment);
  await sendAdjustment(one, "500");
  await one.answer(0, lost);
  await one.close();
  t.mock.method(store, "update", () => {
    throw new Error("denied");
  });

  const two = new Tab("adjustment", createAdjustment);
  await two.open();
  assert.match(two.status(), /读不到这台设备的存储/);
  assert.equal($("adjustment-submit").disabled, true);
});

test("a list read before a newer ledger does not take back what was sent to it", async () => {
  const old = new Tab("adjustment", createAdjustment);
  const read = { epoch: "e1", attempts: await old.dialog.pending() }; // its answers still to come
  const fresh = new Tab("adjustment", createAdjustment);
  fresh.page.ledger = { ...fresh.page.ledger, epoch: "e2" };
  await sendAdjustment(fresh, "500");
  await fresh.close();
  await old.observe([], read);
  assert.deepEqual(inDoubt().length, 1);
  assert.deepEqual(old.texts(), []);

  // A list read after it may: that ledger has been replaced for good.
  old.page.ledger.epoch = "e3";
  await old.observe([]);
  assert.deepEqual(inDoubt(), []);
  assert.deepEqual(old.texts(), ["! 账本恢复或重建过：r +¥500。请在列表里核对"]);
});

// ---------------------------------------------------------------- categories

const kCategories = [{ id: 1, requestId: null, name: "外食", icon: "🍜", version: 1 }];
const catalog = (...more) => ok({ epoch: "e1", categories: [...kCategories, ...more] });

async function sendCategory(it, name) {
  const read = it.calls.length;
  await it.open();
  await it.answer(read, catalog());
  await it.type({ name, icon: "🐈" });
  await it.submit();
}

async function lockDuringClaim(t) {
  const it = new Tab("catalog", createCatalog);
  await sendCategory(it, "Pets");
  await it.answer(1, lost);
  await it.type({ name: "Cats" });
  const committed = Promise.withResolvers();
  const update = store.update.bind(store);
  t.mock.method(store, "update", async (...args) => {
    const result = await update(...args);
    await committed.promise;
    return result;
  });
  await it.submit();
  assert.equal(inDoubt().length, 2);
  await it.close();
  it.page.isStuck = true;
  return { it, release: committed.resolve };
}

test("locking during a claim withdraws only the unsent correction", async (t) => {
  const { it, release } = await lockDuringClaim(t);
  release();
  await flush();
  assert.equal(it.calls.length, 2, "only the list and the original addition were sent");
  assert.match(it.texts().join(), /没有发出.*Cats/);
  const later = new Tab("catalog", createCatalog);
  await later.open();
  assert.equal(later.value("name"), "Pets");
});

test("a failed withdrawal does not hide the lock that stopped the send", async (t) => {
  const { it, release } = await lockDuringClaim(t);
  t.mock.method(saved, "set", () => { throw new Error("unavailable"); });
  release();
  await flush();
  assert.equal(inDoubt().length, 2, "withdrawal failed");
  assert.equal(it.calls.length, 2, "the correction was not sent");
  assert.match(it.texts().join(), /页面已锁定.*没有发出.*Cats/);
});

test("a claim that times out before its read cannot add an unsent attempt later", async (t) => {
  const it = new Tab("catalog", createCatalog);
  await it.open();
  await it.answer(0, catalog());
  await it.type({ name: "Pets", icon: "🐈" });
  const update = store.update.bind(store);
  let resume;
  t.mock.method(store, "update", (...args) => {
    resume = () => update(...args);
    throw new Error("timeout");
  });
  await it.submit();
  await resume();
  assert.deepEqual(inDoubt(), []);
  assert.equal(it.calls.length, 1);
});

test("a failed withdrawal is retried when storage recovers", async (t) => {
  const it = new Tab("catalog", createCatalog);
  await sendCategory(it, "Pets");
  await it.answer(1, lost);
  await it.type({ name: "Cats" });
  const update = store.update.bind(store);
  const fault = t.mock.method(store, "update", () => { throw new Error("unavailable"); });
  fault.mock.mockImplementationOnce(async (...args) => {
    await update(...args);
    throw new Error("timeout");
  });
  await it.submit();
  assert.match(it.status(), /没有发出/);
  assert.equal(inDoubt().length, 2);
  fault.mock.restore();
  await it.close();
  await it.open();
  assert.equal(it.value("name"), "Pets");
  assert.equal(inDoubt().length, 1);
});

test("an unsent retry does not contradict an earlier success", async (t) => {
  const it = new Tab("catalog", createCatalog);
  await sendCategory(it, "Pets");
  await it.close();
  await it.open();
  await it.answer(2, catalog());
  const retry = Promise.withResolvers();
  t.mock.method(store, "update").mock.mockImplementationOnce(() => retry.promise);
  await it.submit();
  await it.close();
  const stored = { id: 17, ...it.calls[1].body, version: 1 };
  await it.answer(1, ok({ categories: [...kCategories, stored] }, 201));
  retry.reject(new Error("timeout"));
  await flush();
  assert.equal(it.calls.length, 3);
  assert.equal(it.texts()[0], "分类已添加：🐈 Pets");
  assert.match(it.texts()[1], /没有发出/);
});

test("a category found on reopening is named without replacing the draft", async () => {
  const it = new Tab("catalog", createCatalog);
  await sendCategory(it, "Pets");
  await it.answer(1, lost);
  await it.close();
  await it.open();
  const stored = { id: 17, ...it.calls[1].body, version: 1 };
  await it.answer(2, catalog(stored));
  assert.match(it.status(), /已有.*Pets/);
  assert.ok($("catalog-submit").disabled, "no need to add it again");
  assert.equal(it.value("name"), "Pets");
  await it.close();
  await it.open();
  const renamed = { ...stored, name: "Cats", version: 2 };
  await it.answer(3, catalog(renamed));
  assert.match(it.status(), /现在是.*Cats/);
  assert.equal(it.value("name"), "Pets");
  await it.submit();
  assert.equal(it.calls[4].path, "/api/categories/17");
  assert.equal(it.calls[4].body.version, 2);
});

test("a category confirmed in another tab while open is identified by its current name", async () => {
  const one = new Tab("catalog", createCatalog);
  const two = new Tab("catalog", createCatalog);
  await sendCategory(one, "Pets");
  await one.answer(1, lost);
  const renamed = { id: 17, ...one.calls[1].body, name: "Cats", version: 2 };
  await two.observe([...kCategories, renamed]);
  await one.close();
  await one.open();
  await one.answer(2, catalog(renamed));
  assert.match(one.status(), /已有.*Cats/);
});

test("the first category reply cannot undo a rename already seen in the list", async () => {
  const it = new Tab("catalog", createCatalog);
  await sendCategory(it, "Pets");
  const original = { id: 17, ...it.calls[1].body, version: 1 };
  await it.observe([...kCategories, { ...original, name: "Cats", version: 2 }]);
  await it.answer(1, ok({ categories: [...kCategories, original] }, 201));
  assert.match(it.status(), /上次填的已经添加了.*Cats/);
  assert.equal(it.value("name"), "Pets");
  await it.submit();
  assert.equal(it.calls[2].body.version, 2);
});

test("a reopened category list also outranks the delayed creation reply", async () => {
  const it = new Tab("catalog", createCatalog);
  await sendCategory(it, "Pets");
  await it.close();
  await it.open();
  const original = { id: 17, ...it.calls[1].body, version: 1 };
  await it.answer(2, catalog({ ...original, name: "Cats", version: 2 }));
  await it.answer(1, ok({ categories: [...kCategories, original] }, 201));
  assert.match(it.status(), /已有.*Cats/);
  assert.deepEqual(it.texts(), ["! 分类已经添加了，但和你填的不一样：🐈 Pets。现在是“🐈 Cats”"]);
});

test("an offline category retry respects a rename seen after the original addition settled", async () => {
  const it = new Tab("catalog", createCatalog);
  await sendCategory(it, "Pets");
  await it.close();
  await it.open();
  await it.answer(2, catalog());
  const stored = { id: 17, ...it.calls[1].body, version: 1 };
  await it.answer(1, ok({ categories: [...kCategories, stored] }, 201));
  await it.observe([...kCategories, { ...stored, name: "Cats", version: 2 }]);
  await it.submit();
  await it.answer(3, lost);
  assert.match(it.status(), /上次填的已经添加了.*Cats/);
  await it.submit();
  assert.equal(it.calls[4].path, "/api/categories/17");
  assert.equal(it.calls[4].body.version, 2);
});

test("a category in a restored snapshot still calls for review", async () => {
  const it = new Tab("catalog", createCatalog);
  await sendCategory(it, "Pets");
  await it.answer(1, lost);
  await it.close();
  await it.open();
  it.page.ledger.epoch = "e2";
  const stored = { id: 17, ...it.calls[1].body, version: 1 };
  await it.answer(2, catalog(stored));
  assert.match(it.status(), /账本恢复或重建过.*核对/);
  assert.ok($("catalog-submit").disabled);
});

test("a category in doubt outlives every refusal of its retry", async () => {
  for (const reply of [
    { status: 401, body: null },
    refused(409, "member_mismatch"),
    refused(400, "invalid_input"),
    refused(409, "category_name_taken", { categories: kCategories }),
    unavailable,
  ]) {
    saved.clear();
    const it = new Tab("catalog", createCatalog);
    await sendCategory(it, "Pets");
    await it.answer(1, lost);
    await it.submit();
    await it.answer(2, reply);
    await it.close();
    const later = new Tab("catalog", createCatalog); // as after signing in again
    await later.open();
    assert.equal(later.value("name"), "Pets", JSON.stringify(reply));
    await later.answer(0, catalog());
    await later.submit();
    assert.equal(later.calls[1].body.requestId, it.calls[1].body.requestId);
  }
});

test("a category once added is not denied because its name is taken", async () => {
  const it = new Tab("catalog", createCatalog);
  await sendCategory(it, "Pets");
  await it.close();
  await it.open();
  await it.answer(2, catalog());
  await it.submit();
  await it.close();
  const categories = [...kCategories, { id: 2, ...it.calls[1].body, version: 1 }];
  await it.answer(1, ok({ categories }, 201));
  await it.answer(3, refused(409, "category_name_taken", { categories }));
  assert.deepEqual(it.texts(), ["分类已添加：🐈 Pets"]);
});

test("a list tells a category as it is, not as it was sent last", async () => {
  const it = new Tab("catalog", createCatalog);
  await sendCategory(it, "Pets");
  await it.answer(1, lost);
  const stored = { id: 2, ...it.calls[1].body, version: 1 };
  await it.type({ name: "Dogs" });
  await it.submit();
  await it.close();
  await it.observe([...kCategories, stored]);
  assert.deepEqual(it.texts(), ["! 分类已经添加了，但和你填的不一样：🐈 Dogs。现在是“🐈 Pets”"]);
  await it.answer(2, lost);
  assert.deepEqual(it.texts(), ["! 分类已经添加了，但和你填的不一样：🐈 Dogs。现在是“🐈 Pets”"]);
});

// ---------------------------------------------------------------- the budget

const budgetAt = (revision, amounts) => ({
  revision,
  changes: Object.entries({ "2026-10": 100, ...amounts }).map(([effectiveMonth, amount]) => ({
    effectiveMonth,
    amount,
    setBy: "a@example.test",
  })),
});
const kPreview = {
  asOfMonth: "2026-12",
  affectedFrom: "2026-12",
  affectedUntil: null,
  deltaBase: 1,
  deltaRemainingAsOf: 1,
};

// Up to the change under way; returns the index of its call.
async function confirmBudget(it, amount) {
  const read = it.calls.length;
  await it.open();
  await it.answer(read, ok(budgetAt(5)));
  await it.type({ month: "2026-12", amount });
  await it.submit();
  await it.answer(read + 1, ok(kPreview));
  await it.submit();
  return read + 2;
}

test("a budget saved by a lost answer is not denied once it has changed again", async () => {
  const it = new Tab("budget", createBudget);
  const first = await confirmBudget(it, "150");
  await it.answer(first, lost);
  await it.submit();
  await it.close();
  const later = budgetAt(7, { "2026-11": 1, "2026-12": 150 });
  await it.answer(first + 1, refused(409, "budget_revision_conflict", later));
  assert.deepEqual(it.texts(), ["! 没有收到结果，预算可能已经改了：2026年12月起每月 ¥150。请在月览里点“改预算”核对"]);

  // Without one in doubt this was refused.
  const other = new Tab("budget", createBudget);
  const only = await confirmBudget(other, "160");
  await other.close();
  await other.answer(only, refused(409, "budget_revision_conflict", later));
  assert.match(other.texts().join(), /^! 预算没有改成/);
});

test("of two changes of one revision each is told, and only one can be saved", async () => {
  const saving = "预算已改好：2026年12月起每月 ¥150";
  const refusal = "! 预算没有改成：2026年12月起每月 ¥170。请在月览里再点“改预算”";
  const now = budgetAt(6, { "2026-12": 150 });

  for (const isFirstLate of [false, true]) {
    const it = new Tab("budget", createBudget);
    const first = await confirmBudget(it, "150");
    await it.close();
    const second = await confirmBudget(it, "170");
    await it.close();

    if (isFirstLate) {
      await it.answer(second, refused(409, "budget_revision_conflict", now));
      await it.answer(first, ok(now));
    } else {
      await it.answer(first, ok(now));
      await it.answer(second, lost);
    }
    assert.deepEqual(it.texts().toSorted(), [refusal, saving].toSorted());
  }
});

test("a possible change ends as refused once another one was made in its place", async () => {
  const it = new Tab("budget", createBudget);
  const first = await confirmBudget(it, "150");
  await it.close();
  const second = await confirmBudget(it, "170");
  await it.close();
  await it.answer(first, lost);
  assert.match(it.texts().join(), /预算可能已经改了：2026年12月起每月 ¥150/);
  await it.answer(second, ok(budgetAt(6, { "2026-12": 170 })));
  assert.deepEqual(it.texts().toSorted(), [
    "! 预算没有改成：2026年12月起每月 ¥150",
    "预算已改好：2026年12月起每月 ¥170",
  ]);
});

test("a possible change ends as saved when it is what refuses the next one", async () => {
  const it = new Tab("budget", createBudget);
  const first = await confirmBudget(it, "150");
  await it.close();
  const second = await confirmBudget(it, "170");
  await it.answer(first, lost);
  await it.answer(second, refused(409, "budget_revision_conflict", budgetAt(6, { "2026-12": 150 })));
  assert.deepEqual(it.texts(), ["预算已改好：2026年12月起每月 ¥150"]);
});

test("what the dialog on show finds out ends the message that it was not known", async () => {
  const it = new Tab("adjustment", createAdjustment);
  await sendAdjustment(it, "500");
  await it.close();
  await it.open();
  await it.answer(0, lost);
  assert.match(it.texts().join(), /可能已经加上了/);
  await it.submit();
  const adjustment = added(it.calls[0], { amount: 900, version: 2 });
  await it.answer(1, refused(409, "request_id_conflict", { adjustment }));
  assert.match(it.status(), /上次填的已经加上了，现在是“.* r \+¥900”/);
  assert.deepEqual(it.texts(), []);
});
