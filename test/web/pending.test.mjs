import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryStore, Outbox } from "../../web/pending.js";

const kMember = "a@example.test";
const entry = (n, fields) => ({ member: kMember, epoch: "e", requestId: `r${n}`, body: `{"n":${n}}`, ...fields });
const ids = (entries) => entries.map(({ requestId }) => requestId);
// Two pages of one browser.
const pages = () => {
  const store = new MemoryStore();
  return [new Outbox(store, kMember), new Outbox(store, kMember)];
};

test("entries of two pages are kept in the order they were made", async () => {
  const [one, two] = pages();
  assert.deepEqual(await one.read(), []);
  assert.deepEqual(await one.add(entry(1)), [entry(1)]);
  await two.add(entry(2));
  assert.deepEqual(ids(await one.add(entry(3))), ["r1", "r2", "r3"]);
  assert.equal(await two.clear(entry(2)), true);
  assert.deepEqual(ids(await one.read()), ["r1", "r3"]);
  assert.equal(await one.clear(entry(2)), false, "only one page settles an entry");
});

test("the same ID in another ledger is another entry", async () => {
  const [one] = pages();
  await one.add(entry(1));
  assert.equal(await one.clear(entry(1, { epoch: "other" })), false);
  await one.setReview(entry(1, { epoch: "other" }), { kind: "restored" });
  assert.deepEqual(await one.read(), [entry(1)]);
});

test("members never see each other's entries", async () => {
  const store = new MemoryStore();
  await new Outbox(store, kMember).add(entry(1));
  const other = new Outbox(store, "b@example.test");
  assert.deepEqual(await other.read(), []);
  await other.add(entry(2, { member: "b@example.test" }));
  assert.deepEqual(ids(await new Outbox(store, kMember).read()), ["r1"]);
});

test("a finding stays until someone who has seen it settles the entry", async () => {
  const [one, two] = pages();
  const [held] = await one.add(entry(1));
  await one.add(entry(2));
  await one.setReview(held, { kind: "restored" });
  await two.setReview(held, { kind: "conflict", expense: null });
  const [reviewed, other] = await two.read();
  assert.deepEqual(reviewed.review, { kind: "restored" }, "the first one");
  assert.equal(other.review, undefined);

  // A late answer to a page that has not seen it.
  assert.equal(await two.clear(held), false);
  assert.deepEqual(ids(await one.read()), ["r1", "r2"]);
  assert.equal(await two.clear(reviewed), true);
  assert.deepEqual(ids(await one.read()), ["r2"]);
});

test("a ledger replacement while a clear waits for storage protects only the old epoch", async () => {
  const store = new MemoryStore();
  const first = new Outbox(store, kMember);
  const old = entry(1);
  const next = entry(2, { epoch: "next" });
  await first.add(old);
  const clearing = new Outbox({ update: async (...args) => {
    await Promise.resolve();
    return store.update(...args);
  } }, kMember);
  const result = clearing.clear(old);
  const publishing = clearing.retire([old.epoch]);
  await first.add(next);
  await publishing;
  assert.equal(await result, false);
  assert.deepEqual(await first.read(), [{ ...old, review: { kind: "restored" } }, next]);
  assert.equal(await clearing.clear(next), true);
});

test("a stale page does not mark later requests from the original ledger as restored", async () => {
  const [stale, current] = pages();
  await current.add(entry(1));
  const [original] = await stale.retire(["e"], "other");
  assert.equal(original.review.kind, "restored");
  await current.add(entry(2));
  assert.deepEqual(await stale.read(), [original, entry(2)]);
  await stale.retire(["other"], "e");
  assert.equal(stale.isRetired("e"), false);
  const returned = entry(1, { review: { kind: "restored", epoch: "e", revision: 1 } });
  assert.deepEqual(await stale.read(), [returned, entry(2)]);
  assert.equal(await stale.clear(original), false);
  assert.equal(await stale.clear(entry(1)), false, "returning alone cannot settle the original request");
});

test("a ledger read and a send can report the same restore before publication completes", async () => {
  const [one] = pages();
  await one.add(entry(1));
  const publishing = one.retire(["e"], "next");
  // The store has committed, but the first caller has not resumed yet.
  const again = one.retire(["e"]);
  const [reviewed] = await publishing;
  assert.deepEqual(reviewed.review, { kind: "restored", epoch: "next" });
  assert.deepEqual(await again, [reviewed]);
  assert.equal(await one.clear(reviewed), true);
});

test("a second restore invalidates decisions about the first one, even without localStorage", async () => {
  const [one, two] = pages();
  await one.add(entry(1));
  const [reviewed] = await one.retire(["e"], "next");
  const returning = one.retire(["next"], "e");
  const [current] = await two.retire(["e"], "third");
  await returning;
  assert.equal(current.review.epoch, "third");
  assert.equal(current.review.kind, "restored");
  await one.setReview(reviewed, { kind: "abandoned" });
  assert.equal(await one.clear(reviewed), false);
  assert.equal(await one.add(entry(2), reviewed), null);
  assert.deepEqual(await one.read(), [current]);
  assert.equal(await two.clear(current), true);
});

test("another observer of the same ledger cannot invalidate a review, but a return trip must", async () => {
  const [one, two] = pages();
  await one.add(entry(1));
  const [reviewed] = await one.retire(["e"], "next");
  assert.deepEqual(await two.retire(["e"], "next"), [reviewed]);

  // Even a page still showing e can see it return after someone else saw next.
  await two.retire([], "e");
  const [current] = await two.retire(["e"], "next");
  assert.equal(await one.clear(reviewed), false);
  assert.equal(await one.add(entry(2), reviewed), null);
  assert.deepEqual(await one.read(), [current]);
  assert.equal(await one.clear(current), true);
});

test("abandoning one correction cannot settle its predecessor on a returning ledger", async () => {
  const [one, two] = pages();
  const original = entry(1);
  const correction = entry(2, { epoch: "next", previous: [original], review: { kind: "abandoned" } });
  await one.add(correction);
  const [current] = await two.retire(["next"], original.epoch);
  assert.equal(await one.clear(correction), false);
  assert.equal(await one.add(entry(3), correction), null);
  assert.deepEqual(current, { ...correction, review: { kind: "restored", epoch: original.epoch } });
});

test("abandoning a correction on a returning ledger does not renew a decision about its replacement", async () => {
  const [one, two] = pages();
  await one.add(entry(1, { previous: [entry(0, { epoch: "first" })] }));
  const [decided] = await one.retire(["e"], "next");
  const [back] = await two.retire(["next"], "e");
  await two.setReview(back, { kind: "abandoned" });
  assert.equal(await one.clear(decided), false, "the ledger has changed since the decision");
  assert.equal(await one.add(entry(2), decided), null);

  const [current] = await two.retire(["e"], "next");
  assert.deepEqual([current.review.kind, current.review.epoch], ["restored", "next"]);
  assert.equal(await one.clear(decided), false);
  assert.equal(await one.add(entry(2), decided), null);
  assert.deepEqual(await one.read(), [current]);
  assert.equal(await one.clear(current), true);
});

test("two pages that checked the same returning ledger need only one to give the entry up", async () => {
  const [one, two] = pages();
  await one.add(entry(1));
  await one.retire(["e"], "next");
  const [back] = await one.retire(["next"], "e");
  await two.setReview(back, { kind: "abandoned" });
  assert.equal(await one.clear(back), true);
});

test("a refused entry may turn out to be one that no ledger takes", async () => {
  const [one] = pages();
  await one.add(entry(1));
  await one.setReview(entry(1), { kind: "refused", message: "no" });
  const [refused] = await one.read();
  const [restored] = await one.setReview(refused, { kind: "restored" });
  assert.deepEqual(restored.review, { kind: "restored" });
  assert.equal(await one.clear(refused), false, "whoever saw only the refusal has not seen this");
});

test("whoever gave an entry up may take it out although another page has learnt of it", async () => {
  const [one, two] = pages();
  const [held] = await one.add(entry(1));
  await two.setReview(held, { kind: "abandoned" });
  assert.equal(await one.clear(held), true);
});

test("a corrected entry takes the place of the first one, which only one page can do", async () => {
  const [one, two] = pages();
  await one.add(entry(1));
  await one.add(entry(2));
  const [reviewed] = await one.setReview(entry(1), { kind: "abandoned" });
  assert.deepEqual(ids(await one.add(entry(3), reviewed)), ["r2", "r3"]);
  assert.equal(await two.add(entry(4), reviewed), null);
  assert.deepEqual(ids(await two.read()), ["r2", "r3"], "and nothing else was added");
});

test("storage that cannot be read is reported, not taken for empty", async () => {
  const broken = { update: () => Promise.reject(new Error("no storage")) };
  await assert.rejects(Outbox.open(kMember, broken));
  assert.equal((await Outbox.open(kMember, new MemoryStore())).isVolatile, false);
  const outbox = Outbox.inMemory(kMember);
  assert.equal(outbox.isVolatile, true);
  assert.equal((await outbox.add(entry(1))).length, 1);
});
