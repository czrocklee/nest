import assert from "node:assert/strict";
import { test } from "node:test";

import "./chinese.mjs";
import { isIcon, isStored } from "../../web/catalog.js";
import { findMerchants } from "../../web/entry.js";

test("an icon is one symbol, however it is made", () => {
  for (const icon of ["🛒", "🛍️", "👨‍👩‍👧", "🇯🇵", "学", "A"]) {
    assert.ok(isIcon(icon), icon);
  }

  for (const text of ["", "🛒🛒", "学校", "AB"]) {
    assert.ok(!isIcon(text), text);
  }
});

test("an edit is stored only as the next version of its category", () => {
  const before = { id: 3, name: "衣物", icon: "👕", version: 4 };
  const edit = { before, name: "网店", icon: "👕" };
  const now = { ...before, name: "网店", version: 5 };
  assert.ok(isStored([now], edit));
  assert.ok(!isStored([{ ...now, version: 6 }], edit));
  assert.ok(!isStored([{ ...now, icon: "🛒" }], edit));
  assert.ok(!isStored([{ ...now, id: 4 }], edit));

  const added = { before: null, name: "宠物", icon: "🐈", requestId: "a" };
  const category = { id: 13, name: "宠物", icon: "🐈", version: 1, requestId: "a" };
  assert.ok(isStored([before, category], added));
  assert.ok(!isStored([before], added));
  assert.ok(isStored([{ ...category, version: 3 }], added)); // changed and changed back
  assert.ok(!isStored([{ ...category, name: "猫" }], added));
  assert.ok(!isStored([{ ...category, requestId: "b" }], added));
  assert.ok(!isStored([{ ...category, requestId: null }], added));
});

test("a merchant's prefix ignores the case of A to Z only", () => {
  const merchants = ["SUMMIT", "Sum", "すき家", "École", "Summit"].map((name, categoryId) => ({ name, categoryId }));
  const matches = (typed) => findMerchants(merchants, { categoryId: 4, typed });
  assert.deepEqual(matches("sUm"), ["Summit", "Sum"]);
  assert.deepEqual(matches("す"), ["すき家"]);
  assert.deepEqual(matches("é"), []);
  assert.deepEqual(matches("Summit"), ["Summit"]);
});
