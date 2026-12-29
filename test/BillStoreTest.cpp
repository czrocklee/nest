// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/BillStore.h>

#include "LedgerFixture.h"

#include <catch2/catch_test_macros.hpp>

using namespace std::chrono_literals;
using nest::BillContent;
using nest::BillStore;
using nest::Error;
using nest::test::codeOf;
using nest::test::LedgerFixture;

namespace
{
  constexpr auto kJanuary = 2027y / std::chrono::January;
  constexpr auto kFebruary = 2027y / std::chrono::February;
  constexpr auto kToday = kFebruary / 10d;

  BillContent swimming(std::optional<std::int64_t> const optAmount = 11'000)
  {
    return {.categoryId = 6, .merchant = "Swimming", .optAmount = optAmount};
  }

  nest::ExpenseDraft lesson(int const n, std::chrono::year_month_day const spentOn)
  {
    return {.requestId = nest::test::requestId(n),
            .amount = 9'000,
            .categoryId = 6,
            .optMerchant = "SWIMMING",
            .spentOn = spentOn};
  }

  bool isRecorded(LedgerFixture& ledger, std::chrono::year_month const month = kFebruary)
  {
    return BillStore{ledger.connection()}.list(month).value().rows.at(0).isRecorded;
  }

  std::string dump(LedgerFixture& ledger)
  {
    return nest::test::rowsAndAuditCount(
      ledger.connection(), "bill", "id, category_id, merchant, amount, skipped_month");
  }
} // namespace

TEST_CASE("BillStore - a bill is recorded once its month has an entry of the category and merchant")
{
  auto ledger = LedgerFixture{kJanuary};
  auto const empty = BillStore{ledger.connection()}.list(kFebruary);
  REQUIRE(empty.has_value());
  CHECK(empty->optEpoch == ledger.epoch());
  CHECK(empty->rows.empty());
  REQUIRE(BillStore{ledger.connection()}.put(swimming(), ledger.writer(kToday)).has_value());
  CHECK_FALSE(isRecorded(ledger));

  // In the month before, in another category, of another merchant, a refund.
  REQUIRE(ledger.create(lesson(1, kJanuary / 31d), kToday).has_value());
  auto other = lesson(2, kToday);
  other.categoryId = 7;
  REQUIRE(ledger.create(other, kToday).has_value());
  other = lesson(3, kToday);
  other.optMerchant = "Swimming pool";
  REQUIRE(ledger.create(other, kToday).has_value());
  other = lesson(4, kToday);
  other.amount = -9'000;
  REQUIRE(ledger.create(other, kToday).has_value());
  CHECK_FALSE(isRecorded(ledger));
  CHECK(isRecorded(ledger, kJanuary));

  // Whatever the amount and the case of the name, until it is deleted.
  auto const res = ledger.create(lesson(5, kFebruary / 1d), kToday);
  REQUIRE(res.has_value());
  CHECK(isRecorded(ledger));
  REQUIRE(ledger.remove(res->expense.id, 1, kToday).has_value());
  CHECK_FALSE(isRecorded(ledger));
}

TEST_CASE("BillStore - one bill for each category and merchant, the last put counting")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = BillStore{ledger.connection()};
  auto const writer = ledger.writer(kToday, nest::test::kOtherActor);
  auto const firstRes = store.put(swimming(), writer);
  REQUIRE(firstRes.has_value());
  REQUIRE(firstRes->size() == 1);
  CHECK(firstRes->at(0).content.optAmount == 11'000);

  auto changed = swimming(std::nullopt);
  changed.merchant = "swimming";
  changed.optSkippedMonth = kFebruary;
  auto const changedRes = store.put(changed, writer);
  REQUIRE(changedRes.has_value());
  REQUIRE(changedRes->size() == 1);
  CHECK(changedRes->at(0).id == firstRes->at(0).id);
  CHECK(changedRes->at(0).content.merchant == "swimming");
  CHECK_FALSE(changedRes->at(0).content.optAmount.has_value());
  CHECK(changedRes->at(0).content.optSkippedMonth == kFebruary);

  // Again, as after a lost answer.
  auto const changedOnce = dump(ledger);
  CHECK(store.put(changed, writer)->size() == 1);
  CHECK(dump(ledger) == changedOnce);

  auto other = swimming();
  other.categoryId = 7;
  CHECK(store.put(other, writer)->size() == 2);
  auto const leftRes = store.remove(firstRes->at(0).id, writer);
  REQUIRE(leftRes.has_value());
  REQUIRE(leftRes->size() == 1);
  CHECK(leftRes->at(0).content.categoryId == 7);

  // Again, as after a lost answer.
  auto const before = dump(ledger);
  CHECK(store.remove(firstRes->at(0).id, writer)->size() == 1);
  CHECK(dump(ledger) == before);

  // Nor does it ever hit a bill that came later.
  auto const lastId = leftRes->at(0).id;
  REQUIRE(store.remove(lastId, writer).has_value());
  REQUIRE(store.put(other, writer)->at(0).id > lastId);
  CHECK(store.remove(lastId, writer)->size() == 1);
  CHECK(ledger.connection()
          .execAndGet("SELECT group_concat(actor || ' ' || command || ' ' || entity_id || ' ' || "
                      "coalesce(before_json, '-') || ' ' || coalesce(after_json, '-'), '\n') "
                      "FROM (SELECT * FROM audit_log WHERE command LIKE 'bill.%' AND entity_id = '1' ORDER BY id)")
          .getString() ==
        R"(b@example.test bill.put 1 - {"categoryId":6,"merchant":"Swimming","amount":11000})"
        "\n"
        R"(b@example.test bill.put 1 {"categoryId":6,"merchant":"Swimming","amount":11000} )"
        R"({"categoryId":6,"merchant":"swimming","skippedMonth":"2027-02"})"
        "\n"
        R"(b@example.test bill.delete 1 {"categoryId":6,"merchant":"swimming","skippedMonth":"2027-02"} -)");
}

TEST_CASE("BillStore - a refused write changes nothing")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = BillStore{ledger.connection()};
  REQUIRE(store.put(swimming(), ledger.writer(kToday)).has_value());
  auto const before = dump(ledger);
  auto unknown = swimming();
  unknown.categoryId = 99;
  auto restored = ledger.writer(kToday);
  restored.epoch = nest::test::requestId(77);
  auto const early = ledger.writer(2026y / std::chrono::December / 31d);

  CHECK(codeOf(store.put(unknown, ledger.writer(kToday))) == Error::Code::InvalidInput);
  CHECK(codeOf(store.put(swimming(1), restored)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.remove(1, restored)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.put(swimming(1), early)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(store.remove(1, early)) == Error::Code::LedgerNotStarted);
  nest::test::failAuditInserts(ledger.connection());
  CHECK_FALSE(store.put(swimming(1), ledger.writer(kToday)).has_value());
  CHECK_FALSE(store.remove(1, ledger.writer(kToday)).has_value());
  CHECK(dump(ledger) == before);
}
