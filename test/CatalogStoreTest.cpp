// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/CatalogStore.h>

#include "LedgerFixture.h"
#include "TestSupport.h"
#include <nest/Error.h>
#include <nest/ExpenseStore.h>

#include <catch2/catch_test_macros.hpp>

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using nest::CatalogStore;
using nest::CategoryDraft;
using nest::CategoryUpdate;
using nest::Error;
using nest::test::codeOf;
using nest::test::LedgerFixture;

namespace
{
  constexpr auto kMonth = 2027y / std::chrono::January;
  constexpr auto kToday = kMonth / 10d;
  constexpr std::int64_t kSchool = 5;
  constexpr std::int64_t kHomeFurnishings = 12;

  std::string dump(LedgerFixture& ledger)
  {
    return nest::test::rowsAndAuditCount(ledger.connection(), "category", "id, name, icon, sort_order, version");
  }
} // namespace

TEST_CASE("CatalogStore - the default categories come in entry-panel order")
{
  auto ledger = LedgerFixture{kMonth};
  auto const res = nest::CatalogStore{ledger.connection()}.categories();
  REQUIRE(res.has_value());
  auto names = std::string{};

  for (auto const& category : *res)
  {
    names += category.name + " ";
  }

  CHECK(names == "超市日用 便利店 外食 交通 学校 课外班 孩子 医疗 水电网话 订阅 衣物 家电家具 玩乐 旅行 人情 保险 税费 "
                 "零用现金 其他 ");
}

TEST_CASE("CatalogStore - the order by use counts what was recorded in a period")
{
  auto ledger = LedgerFixture{kMonth};
  auto const store = nest::CatalogStore{ledger.connection()};
  auto const january = 2027y / std::chrono::January;
  auto const february = 2027y / std::chrono::February;
  auto const april = 2027y / std::chrono::April;
  auto const may = 2027y / std::chrono::May;
  std::int32_t serial = 0;
  auto const record = [&](std::int64_t const categoryId,
                          std::chrono::year_month_day const today,
                          std::int32_t const count,
                          std::int32_t const amount = 1)
  {
    std::int64_t lastId = 0;

    for (std::int32_t i = 0; i < count; ++i)
    {
      auto const res = ledger.create(
        nest::ExpenseDraft{
          .requestId = nest::test::requestId(++serial),
          .amount = amount,
          .categoryId = categoryId,
          .spentOn = january / 5,
        },
        today);
      REQUIRE(res.has_value());
      lastId = res->expense.id;
    }

    return lastId;
  };
  using Ids = std::vector<std::int64_t>;
  auto const byUse = [&]
  {
    auto const res = store.catalog(
      std::chrono::sys_days{february / 1}, std::chrono::sys_days{may / 1}, std::chrono::sys_days{may / 1});
    REQUIRE(res.has_value());
    return res->byUse;
  };
  CHECK(byUse() == Ids{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19});

  constexpr auto kBeforePeriod = kMonth / 31d;
  record(1, kBeforePeriod, 3);
  record(2, may / 1, 3); // back-dated, but entered after the period
  CHECK(byUse() == Ids{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19});

  record(kHomeFurnishings, february / 1, 1);
  auto const lastId = record(7, april / 30, 2);
  constexpr auto kRefundDate = 2027y / std::chrono::March / 5d;
  record(kSchool, kRefundDate, 4, -1); // refunds
  auto const order = Ids{7, 12, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 13, 14, 15, 16, 17, 18, 19};
  CHECK(byUse() == order);

  // What happens to those entries later moves nothing.
  REQUIRE(
    ledger
      .update(lastId, nest::ExpenseUpdate{.version = 1, .amount = -1, .categoryId = 9, .spentOn = january / 5}, may / 2)
      .has_value());
  REQUIRE(ledger.remove(lastId - 1, 1, may / 2).has_value());
  CHECK(byUse() == order);
}

TEST_CASE("CatalogStore - a category recorded twice within a day is one of these days")
{
  auto ledger = LedgerFixture{kMonth};
  std::int32_t serial = 0;
  auto const record = [&](std::int64_t const categoryId, std::chrono::year_month_day const today)
  {
    auto const res = ledger.create(
      nest::ExpenseDraft{
        .requestId = nest::test::requestId(++serial),
        .amount = 100,
        .categoryId = categoryId,
        .spentOn = kMonth / 1d,
      },
      today);
    REQUIRE(res.has_value());
    return res->expense.id;
  };
  auto const lately = [&](std::chrono::sys_seconds const now)
  { return CatalogStore{ledger.connection()}.catalog({}, {}, now).value().lately; };
  constexpr std::int64_t kTravel = 14;
  constexpr std::int64_t kUtilities = 9;
  constexpr auto kPreviousDay = kMonth / 19d;
  constexpr auto kRecordDay = kMonth / 20d;
  constexpr auto kNoonTime = std::chrono::sys_days{kRecordDay} + std::chrono::hours{12};
  record(kTravel, kPreviousDay);
  record(kTravel, kRecordDay);
  record(3, kRecordDay);
  CHECK(lately(kNoonTime).empty());
  auto const second = record(kTravel, kRecordDay);
  record(kUtilities, kRecordDay);
  record(kUtilities, kRecordDay);
  CHECK(lately(kNoonTime) == std::vector<std::int64_t>{9, 14});
  CHECK(lately(std::chrono::sys_days{kMonth / 21d} - std::chrono::seconds{1}) == std::vector<std::int64_t>{9, 14});
  CHECK(lately(std::chrono::sys_days{kMonth / 21d}).empty());
  REQUIRE(ledger.remove(second, 1, kRecordDay).has_value());
  CHECK(lately(kNoonTime) == std::vector<std::int64_t>{9});
}

TEST_CASE("CatalogStore - each category has its merchants, latest first")
{
  auto ledger = LedgerFixture{kMonth};
  auto const store = CatalogStore{ledger.connection()};
  std::int32_t serial = 0;
  auto const record = [&](std::int64_t const categoryId, std::optional<std::string> const& optMerchant)
  {
    REQUIRE(ledger
              .create(nest::ExpenseDraft{.requestId = nest::test::requestId(++serial),
                                         .amount = 1,
                                         .categoryId = categoryId,
                                         .optMerchant = optMerchant,
                                         .spentOn = kMonth / 1},
                      kMonth / 2)
              .has_value());
  };
  auto const listed = [&]
  {
    auto const res = store.merchants();
    REQUIRE(res.has_value());
    CHECK(res->optEpoch == ledger.epoch());
    auto text = std::string{};

    for (auto const& merchant : res->rows)
    {
      text += merchant.name + std::to_string(merchant.categoryId) + "|";
    }

    return text;
  };

  CHECK(listed().empty());
  record(kSchool, "RAIL");
  record(1, "SUMMIT");
  record(kHomeFurnishings, "RAIL"); // another purpose, so listed there too
  record(1, "面包店");
  record(1, std::nullopt);
  record(1, "Ａ");
  record(1, "ａ"); // not a letter from A to Z
  record(1, "Summit");
  CHECK(listed() == "Summit1|ａ1|Ａ1|面包店1|RAIL12|RAIL5|");

  ledger.connection().exec("UPDATE expense SET deleted_at = 'x' WHERE merchant = 'Summit'");
  CHECK(listed() == "ａ1|Ａ1|面包店1|RAIL12|SUMMIT1|RAIL5|");

  ledger.connection().exec("UPDATE expense SET category_id = 12, merchant = 'Rail' WHERE merchant = '面包店'");
  CHECK(listed() == "ａ1|Ａ1|Rail12|SUMMIT1|RAIL5|");
}

TEST_CASE("CatalogStore - a new category comes last and is audited")
{
  auto ledger = LedgerFixture{kMonth};
  auto const res =
    CatalogStore{ledger.connection()}.create({.requestId = nest::test::requestId(1), .name = "宠物", .icon = "🐈"},
                                             ledger.writer(kToday, nest::test::kOtherActor));
  REQUIRE(res.has_value());
  REQUIRE(res->size() == 20);
  CHECK(res->back().name == "宠物");
  CHECK(res->back().icon == "🐈");
  CHECK(res->back().version == 1);
  CHECK(res->back().optRequestId == nest::test::requestId(1));
  CHECK(ledger.connection()
          .execAndGet("SELECT command || entity_id || actor || coalesce(before_json, '-') || after_json "
                      "FROM audit_log ORDER BY id DESC LIMIT 1")
          .getString() == R"(category.create20b@example.test-{"name":"宠物","icon":"🐈","version":1})");
}

TEST_CASE("CatalogStore - the same request adds a category once")
{
  auto ledger = LedgerFixture{kMonth};
  auto store = CatalogStore{ledger.connection()};
  auto const draft = CategoryDraft{.requestId = nest::test::requestId(1), .name = "Pets", .icon = "🐈"};
  REQUIRE(store.create(draft, ledger.writer(kToday)).has_value());
  auto const before = dump(ledger);
  auto const againRes = store.create(draft, ledger.writer(kToday));
  REQUIRE(againRes.has_value());
  CHECK(againRes->size() == 20);
  CHECK(dump(ledger) == before);

  // Renamed since, its old name is free, but the request is not.
  REQUIRE(store.update(20, {.version = 1, .name = "Cats", .icon = "🐈"}, ledger.writer(kToday)).has_value());
  auto const renamed = dump(ledger);
  auto const conflictRes = store.create(draft, ledger.writer(kToday));
  REQUIRE_FALSE(conflictRes.has_value());
  CHECK(conflictRes.error().code == Error::Code::RequestIdConflict);
  CHECK(dump(ledger) == renamed);
}

TEST_CASE("CatalogStore - an update replaces one version, and old entries keep the category")
{
  auto ledger = LedgerFixture{kMonth};
  constexpr auto kBeforeRename = kMonth / 5d;
  ledger.spend(100, kBeforeRename);
  auto store = CatalogStore{ledger.connection()};
  auto const update = CategoryUpdate{.version = 1, .name = "超市", .icon = "🛍️"};
  auto const res = store.update(1, update, ledger.writer(kToday));
  REQUIRE(res.has_value());
  CHECK(res->front().name == "超市");
  CHECK(res->front().version == 2);
  CHECK(
    ledger.connection()
      .execAndGet("SELECT command || entity_id || before_json || after_json FROM audit_log ORDER BY id DESC LIMIT 1")
      .getString() == R"(category.update1{"name":"超市日用","icon":"🛒","version":1})"
                      R"({"name":"超市","icon":"🛍️","version":2})");
  CHECK(ledger.connection().execAndGet("SELECT category_id FROM expense").getInt() == 1);

  auto const before = dump(ledger);
  auto const againRes = store.update(1, update, ledger.writer(kToday));
  REQUIRE_FALSE(againRes.has_value());
  CHECK(againRes.error().code == Error::Code::VersionConflict);
  CHECK(dump(ledger) == before);

  // Its own name does not count as taken.
  CHECK(store.update(1, {.version = 2, .name = "超市", .icon = "🛒"}, ledger.writer(kToday)).has_value());
}

TEST_CASE("CatalogStore - a refused write changes nothing")
{
  auto ledger = LedgerFixture{kMonth};
  auto store = CatalogStore{ledger.connection()};
  auto const before = dump(ledger);
  auto old = ledger.writer(kToday);
  old.epoch = "another";
  auto const writer = ledger.writer(kToday);
  auto const draft = CategoryDraft{.requestId = nest::test::requestId(1), .name = "x", .icon = "x"};

  CHECK(codeOf(store.create({.requestId = draft.requestId, .name = "外食", .icon = "x"}, writer)) ==
        Error::Code::CategoryNameTaken);
  CHECK(codeOf(store.update(1, {.version = 1, .name = "外食", .icon = "x"}, writer)) == Error::Code::CategoryNameTaken);
  CHECK(codeOf(store.update(99, {.version = 1, .name = "x", .icon = "x"}, writer)) == Error::Code::NotFound);
  CHECK(codeOf(store.create(draft, old)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.update(1, {.version = 7, .name = "x", .icon = "x"}, old)) == Error::Code::LedgerRestored);
  CHECK(dump(ledger) == before);

  nest::test::failAuditInserts(ledger.connection());
  CHECK_FALSE(store.create(draft, writer).has_value());
  CHECK_FALSE(store.update(1, {.version = 1, .name = "x", .icon = "x"}, writer).has_value());
  CHECK(dump(ledger) == before);
}
