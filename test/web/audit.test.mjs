// How the page tells what a command in the audit log did.

import "./chinese.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

const { describeAudit } = await import("../../web/audit.js");
const { page } = await import("../../web/page.js");

page.categories = [
  { id: 1, name: "外食", icon: "🍜" },
  { id: 2, name: "旅行", icon: "🧳" },
];

const describe = (command, before, after, at = "2026-12-24T03:00:00Z") => {
  const { icon, name, kind, lines } = describeAudit({ at, command, before, after });
  return [[icon, name, kind].filter(Boolean).join(" "), ...lines];
};

const expense = { requestId: "r", amount: 1280, currency: "JPY", categoryId: 1, merchant: "Summit", note: "", spentOn: "2020-12-03", version: 1 };

test("an expense is told by what it was, and a change by what differs", () => {
  assert.deepEqual(describe("expense.create", null, expense), ["🍜 Summit 外食", "新加 ¥1,280 2020年12月3日"]);
  const deleted = { ...expense, merchant: undefined, note: "两份", deletedAt: "x" };
  assert.deepEqual(describe("expense.delete", expense, deleted), ["🍜 外食", "删除 ¥1,280 2020年12月3日"]);
  assert.deepEqual(describe("expense.restore", deleted, { ...deleted, deletedAt: undefined }), [
    "🍜 外食",
    "恢复 ¥1,280 2020年12月3日 两份",
  ]);
  assert.deepEqual(describe("expense.update", expense, { ...expense, amount: 1820, version: 2 }), [
    "🍜 Summit 外食",
    "金额 ¥1,280 → ¥1,820",
  ]);
  const yuan = { amount: 2409, currency: "CNY", originalAmount: 10000, rateMicro: 24_091_000, rateDate: "2020-12-02" };
  const other = { ...expense, ...yuan, categoryId: 2, merchant: undefined, note: "打车", spentOn: "2020-11-30" };
  assert.deepEqual(describe("expense.update", expense, other), [
    "🧳 旅行",
    "金额 ¥1,280 → ¥2,409（100元）",
    "日期 2020年12月3日 → 2020年11月30日",
    "分类 外食 → 旅行",
    "商家 Summit → 无",
    "备注 无 → 打车",
  ]);
  assert.deepEqual(describe("expense.update", expense, { ...expense, version: 2 }), ["🍜 Summit 外食", "内容没有变"]);
  assert.deepEqual(describe("expense.abandon", null, { requestId: "r" }), ["✕ 放弃了一笔没记上的"]);
});

test("a one-day event in history has one localized date", () => {
  const event = { title: "春游", startsOn: "2020-04-03", endsOn: "2020-04-03", note: "海边" };
  assert.deepEqual(describe("event.put", null, event).slice(1), ["新加 2020年4月3日 海边"]);
});

test("the settings are told too", () => {
  const bonus = { amount: 500000, reason: "年终奖", madeOn: "2020-12-03", version: 1, deleted: false };
  assert.deepEqual(describe("adjustment.create", null, bonus), ["⚖️ 年终奖 调整", "新加 +¥500,000 2020年12月3日"]);
  assert.deepEqual(describe("adjustment.update", bonus, { ...bonus, amount: -500, reason: "罚款", madeOn: "2020-12-04" }), [
    "⚖️ 罚款 调整",
    "金额 +¥500,000 → −¥500",
    "原因 年终奖 → 罚款",
    "日期 2020年12月3日 → 2020年12月4日",
  ]);
  assert.deepEqual(describe("adjustment.delete", bonus, { ...bonus, deleted: true }), [
    "⚖️ 年终奖 调整",
    "删除 +¥500,000 2020年12月3日",
  ]);

  const cat = { name: "宠物", icon: "🐈", version: 1 };
  assert.deepEqual(describe("category.create", null, cat), ["🐈 宠物 分类", "新加"]);
  assert.deepEqual(describe("category.update", cat, { name: "狗", icon: "🐕", version: 2 }), [
    "🐕 狗 分类",
    "名称 宠物 → 狗",
    "图标 🐈 → 🐕",
  ]);

  const budget = { effectiveMonth: "2027-02", amount: 280000 };
  assert.deepEqual(describe("budget.put", null, budget), ["💰 每月预算", "新加 2027年2月起每月 ¥280,000"]);
  assert.deepEqual(describe("budget.put", budget, { ...budget, amount: 0 }), ["💰 每月预算", "2027年2月起 ¥280,000 → ¥0"]);
  assert.deepEqual(describe("budget.delete", budget, null), ["💰 每月预算", "删除 2027年2月起每月 ¥280,000"]);

  assert.deepEqual(describe("ledger.setup", null, { startMonth: "2027-01", initialBudget: 300000, epoch: "x" }), [
    "📒 账本",
    "设置好了：从 2027年1月开始，每月 ¥300,000",
  ]);
  assert.deepEqual(describe("ledger.restore", null, null), ["ledger.restore"], "one that the page does not know yet");
});

test("a literal value like the label for nothing is a change", () => {
  const empty = { ...expense, merchant: undefined };
  assert.deepEqual(describe("expense.update", empty, { ...empty, merchant: "无", note: "无" }).slice(1), [
    '商家 无 → "无"',
    '备注 无 → "无"',
  ]);
  const bill = { categoryId: 1, merchant: "Shop" };
  assert.deepEqual(describe("bill.put", bill, { ...bill, merchant: "SHOP" }).slice(1), ["商家 Shop → SHOP"]);
});

test("a bill is skipped for the month of the change", () => {
  const bill = { categoryId: 1, merchant: "食堂", amount: 9000 };
  const skipped = { ...bill, skippedMonth: "2026-12" };
  assert.deepEqual(describe("bill.put", null, bill), ["🍜 食堂 每月提醒", "新加 ¥9,000"]);
  assert.deepEqual(describe("bill.put", null, { ...skipped, amount: undefined }), [
    "🍜 食堂 每月提醒",
    "新加",
    "2026年12月不用记",
  ]);
  assert.deepEqual(describe("bill.put", bill, { ...bill, amount: undefined }), [
    "🍜 食堂 每月提醒",
    "金额 ¥9,000 → 每月不一样",
  ]);
  assert.deepEqual(describe("bill.put", bill, skipped), ["🍜 食堂 每月提醒", "2026年12月不用记"]);
  assert.deepEqual(describe("bill.put", skipped, bill), ["🍜 食堂 每月提醒", "2026年12月又要记"]);
  // In Tokyo it is January by then, so that December is forgotten is no news.
  assert.deepEqual(describe("bill.put", skipped, { ...bill, amount: 1 }, "2026-12-31T15:30:00Z"), [
    "🍜 食堂 每月提醒",
    "金额 ¥9,000 → ¥1",
  ]);
  assert.deepEqual(describe("bill.delete", bill, null), ["🍜 食堂 每月提醒", "删除 ¥9,000"]);
});
