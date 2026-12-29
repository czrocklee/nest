import assert from "node:assert/strict";
import { test } from "node:test";

import "./chinese.mjs";
import { describePreview } from "../../web/budget.js";
import { parseAmount } from "../../web/entry.js";

const preview = {
  asOfMonth: "2027-02",
  affectedFrom: "2027-02",
  affectedUntil: "2027-03",
  deltaBase: 20000,
  deltaRemainingAsOf: 20000,
};

test("a preview names the months it is about", () => {
  assert.equal(describePreview(preview), "只有2027年2月，每月预算变化：+¥20,000；截至2027年2月的余额变化：+¥20,000");
  assert.equal(
    describePreview({ ...preview, affectedUntil: "2028-01", deltaBase: -5, deltaRemainingAsOf: -10 }),
    "2027年2月到2027年12月，每月预算变化：−¥5；截至2027年2月的余额变化：−¥10",
  );
  assert.equal(
    describePreview({ ...preview, affectedFrom: "2027-06", affectedUntil: null, deltaRemainingAsOf: 0 }),
    "2027年6月起，每月预算变化：+¥20,000；截至2027年2月的余额变化：不变",
  );
});

test("a budget may be larger than one entry", () => {
  assert.equal(parseAmount("100,000,000"), null);
  assert.equal(parseAmount("100,000,000", 100_000_000), 100_000_000);
  assert.equal(parseAmount("100,000,001", 100_000_000), null);
});
