// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/AdjustmentStore.h>

#include "LedgerFixture.h"
#include "TestSupport.h"
#include <nest/Error.h>

#include <catch2/catch_test_macros.hpp>

#include <chrono>
#include <cstdint>
#include <string>

using namespace std::chrono_literals;
using nest::AdjustmentContent;
using nest::AdjustmentStore;
using nest::Error;
using nest::test::codeOf;
using nest::test::LedgerFixture;

namespace
{
  constexpr auto kJanuary = 2027y / std::chrono::January;
  constexpr auto kFebruary = 2027y / std::chrono::February;
  constexpr auto kToday = kFebruary / 10d;

  AdjustmentContent content(std::int64_t const amount, std::chrono::year_month_day const madeOn = kJanuary / 5d)
  {
    return {.amount = amount, .reason = "年终奖", .madeOn = madeOn};
  }

  std::string dump(LedgerFixture& ledger)
  {
    return nest::test::rowsAndAuditCount(
      ledger.connection(), "adjustment", "id, amount, reason, made_on, version, deleted_at");
  }
} // namespace

TEST_CASE("AdjustmentStore - money put in raises the balance from its month on, and is not spending")
{
  auto ledger = LedgerFixture{kJanuary};
  constexpr auto kPurchaseDate = kJanuary / 9d;
  constexpr std::int64_t kPurchaseAmount = 30'000;
  ledger.spend(kPurchaseAmount, kPurchaseDate);
  auto store = AdjustmentStore{ledger.connection()};
  REQUIRE(store.create(nest::test::requestId(1), content(50'000), ledger.writer(kToday)).has_value());
  REQUIRE(store.create(nest::test::requestId(2), content(-20'000, kFebruary / 1d), ledger.writer(kToday)).has_value());

  auto const january = ledger.balance(kJanuary, kFebruary);
  CHECK(january.base == 100'000);
  CHECK(january.adjusted == 50'000);
  CHECK(january.available == 150'000);
  CHECK(january.spent == 30'000);
  CHECK(january.remaining == 120'000);
  auto const february = ledger.balance(kFebruary, kFebruary);
  CHECK(february.carryover == 120'000);
  CHECK(february.adjusted == -20'000);
  CHECK(february.available == 200'000);
  CHECK(february.remaining == 200'000);
}

TEST_CASE("AdjustmentStore - the same request again adds nothing, even on a later day")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = AdjustmentStore{ledger.connection()};
  auto const id = nest::test::requestId(1);
  auto const firstRes = store.create(id, content(500, kToday), ledger.writer(kToday));
  REQUIRE(firstRes.has_value());
  auto const before = dump(ledger);
  auto const againRes = store.create(id, content(500, kToday), ledger.writer(kFebruary / 11d));
  REQUIRE(againRes.has_value());
  CHECK(againRes->id == firstRes->id);
  CHECK(codeOf(store.create(id, content(501, kToday), ledger.writer(kToday))) == Error::Code::RequestIdConflict);

  // The same request from the other member is not theirs to replay.
  CHECK(codeOf(store.create(id, content(500, kToday), ledger.writer(kToday, nest::test::kOtherActor))) ==
        Error::Code::RequestIdConflict);
  CHECK(dump(ledger) == before);

  // Nor after it was deleted.
  REQUIRE(store.remove(firstRes->id, 1, ledger.writer(kToday)).has_value());
  CHECK(codeOf(store.create(id, content(500, kToday), ledger.writer(kToday))) == Error::Code::RequestIdConflict);
  CHECK(store.findByRequest(id).value().optDeletedAt.has_value());
  CHECK(ledger.balance(kFebruary, kFebruary).adjusted == 0);
}

TEST_CASE("AdjustmentStore - after a clock rollback a now-future date is valid only for replay")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = AdjustmentStore{ledger.connection()};
  auto const id = nest::test::requestId(1);
  auto const draft = content(500, kToday);
  auto const createdRes = store.create(id, draft, ledger.writer(kToday));
  REQUIRE(createdRes.has_value());
  auto const before = ledger.connection().getTotalChanges();
  auto const earlier = ledger.writer(kFebruary / 9d);

  auto const replayRes = store.create(id, draft, earlier);
  REQUIRE(replayRes.has_value());
  CHECK(replayRes->id == createdRes->id);
  CHECK(replayRes->content == draft);
  CHECK(codeOf(store.create(nest::test::requestId(2), draft, earlier)) == Error::Code::InvalidInput);
  CHECK(ledger.connection().getTotalChanges() == before);
}

TEST_CASE("AdjustmentStore - each version is changed once, with an audit record")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = AdjustmentStore{ledger.connection()};
  auto const createdRes = store.create(nest::test::requestId(1), content(500), ledger.writer(kToday));
  REQUIRE(createdRes.has_value());
  auto const id = createdRes->id;
  auto const updatedRes = store.update(id, 1, content(-700, kFebruary / 2d), ledger.writer(kToday));
  REQUIRE(updatedRes.has_value());
  CHECK(updatedRes->version == 2);
  CHECK(updatedRes->content == content(-700, kFebruary / 2d));
  auto const emptyRes = store.list(kJanuary, kFebruary);
  REQUIRE(emptyRes.has_value());
  CHECK(emptyRes->optEpoch == ledger.epoch());
  CHECK(emptyRes->rows.empty());
  CHECK(store.list(kFebruary, kFebruary).value().rows.size() == 1);
  CHECK(codeOf(store.update(id, 1, content(1), ledger.writer(kToday))) == Error::Code::VersionConflict);
  CHECK(codeOf(store.remove(id, 1, ledger.writer(kToday))) == Error::Code::VersionConflict);
  REQUIRE(store.remove(id, 2, ledger.writer(kToday)).has_value());
  CHECK(store.list(kFebruary, kFebruary).value().rows.empty());
  CHECK(codeOf(store.update(id, 3, content(1), ledger.writer(kToday))) == Error::Code::VersionConflict);
  CHECK(codeOf(store.remove(id, 3, ledger.writer(kToday))) == Error::Code::VersionConflict);
  CHECK(ledger.connection()
          .execAndGet("SELECT group_concat(command || ' ' || coalesce(before_json, '-') || ' ' || after_json, '\n') "
                      "FROM (SELECT * FROM audit_log WHERE command LIKE 'adjustment.%' ORDER BY id)")
          .getString() ==
        R"(adjustment.create - {"amount":500,"reason":"年终奖","madeOn":"2027-01-05","version":1,"deleted":false})"
        "\n"
        R"(adjustment.update {"amount":500,"reason":"年终奖","madeOn":"2027-01-05","version":1,"deleted":false} )"
        R"({"amount":-700,"reason":"年终奖","madeOn":"2027-02-02","version":2,"deleted":false})"
        "\n"
        R"(adjustment.delete {"amount":-700,"reason":"年终奖","madeOn":"2027-02-02","version":2,"deleted":false} )"
        R"({"amount":-700,"reason":"年终奖","madeOn":"2027-02-02","version":3,"deleted":true})");
}

TEST_CASE("AdjustmentStore - a refused write changes nothing")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = AdjustmentStore{ledger.connection()};
  REQUIRE(store.create(nest::test::requestId(1), content(500), ledger.writer(kToday)).has_value());
  auto const before = dump(ledger);
  auto const old = ledger.staleWriter(kToday);
  auto const other = nest::test::requestId(2);
  CHECK(codeOf(store.create(other, content(1), old)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.create(nest::test::requestId(1), content(500), old)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.update(1, 9, content(1), old)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.remove(1, 9, old)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.update(9, 1, content(1), ledger.writer(kToday))) == Error::Code::NotFound);
  CHECK(codeOf(store.remove(9, 1, ledger.writer(kToday))) == Error::Code::NotFound);

  for (auto const date : {2026y / std::chrono::December / 31d, kFebruary / 11d})
  {
    CHECK(codeOf(store.create(other, content(1, date), ledger.writer(kToday))) == Error::Code::InvalidInput);
    CHECK(codeOf(store.update(1, 1, content(1, date), ledger.writer(kToday))) == Error::Code::InvalidInput);
  }

  nest::test::failAuditInserts(ledger.connection());
  CHECK_FALSE(store.create(other, content(1), ledger.writer(kToday)).has_value());
  CHECK_FALSE(store.update(1, 1, content(1), ledger.writer(kToday)).has_value());
  CHECK_FALSE(store.remove(1, 1, ledger.writer(kToday)).has_value());
  CHECK(dump(ledger) == before);
}

TEST_CASE("AdjustmentStore - nothing changes while the ledger has not started")
{
  auto ledger = LedgerFixture{kFebruary};
  auto store = AdjustmentStore{ledger.connection()};
  REQUIRE(store.create(nest::test::requestId(1), content(500, kToday), ledger.writer(kToday)).has_value());
  auto const before = dump(ledger);

  // Only a clock set back can put an existing adjustment before the start.
  auto const early = ledger.writer(kJanuary / 10d);
  CHECK(codeOf(store.create(nest::test::requestId(2), content(1, kJanuary / 10d), early)) ==
        Error::Code::LedgerNotStarted);
  CHECK(codeOf(store.update(1, 1, content(1, kToday), early)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(store.update(1, 9, content(1, kToday), early)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(store.update(9, 1, content(1, kToday), early)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(store.remove(1, 1, early)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(store.remove(9, 1, early)) == Error::Code::LedgerNotStarted);
  CHECK(dump(ledger) == before);
}
