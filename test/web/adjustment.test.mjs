import assert from "node:assert/strict";
import { test } from "node:test";

import "./chinese.mjs";
import { matchEdit } from "../../web/adjustment.js";

const content = { amount: 500, reason: "r", madeOn: "2027-01-05" };
const stored = { id: 1, requestId: "a", ...content, version: 1, deletedAt: null };
const isStored = (now, edit) => matchEdit(now, edit) === "done";

test("an answer shows an adjustment as stored only under its own request and with what was sent", () => {
  const added = { before: null, content, requestId: "a" };
  assert.ok(isStored(stored, added));
  assert.ok(!isStored({ ...stored, requestId: "b" }, added));
  assert.ok(isStored({ ...stored, version: 3 }, added)); // changed and changed back

  for (const other of [{ amount: 1 }, { reason: "s" }, { madeOn: "2027-01-06" }]) {
    assert.ok(!isStored({ ...stored, ...other }, added), Object.keys(other)[0]);
  }

  assert.ok(!isStored({ ...stored, deletedAt: "t" }, added));

  const removed = { before: stored, content: null, requestId: "a" };
  assert.ok(isStored({ ...stored, version: 2, deletedAt: "t" }, removed));
  assert.ok(!isStored({ ...stored, version: 2 }, removed));
  assert.ok(!isStored({ ...stored, version: 3, deletedAt: "t" }, removed));
});
