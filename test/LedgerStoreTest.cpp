// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/LedgerStore.h>

#include "TestSupport.h"

#include <SQLiteCpp/Database.h>
#include <catch2/catch_test_macros.hpp>

#include <chrono>
#include <utility>

using namespace std::chrono_literals;
using nest::test::codeOf;

namespace
{
  constexpr auto kJanuary = std::chrono::year_month{2027y, std::chrono::January};
  constexpr auto kDecember = std::chrono::year_month{2026y, std::chrono::December};

  nest::LedgerSetupRequest setupRequest(std::int64_t const budget = 100'000)
  {
    return nest::LedgerSetupRequest{
      .startMonth = kJanuary,
      .initialBudget = budget,
      .actor = "yang@example.test",
      .requestedAt = std::chrono::sys_days{2026y / std::chrono::December / 20d},
    };
  }
} // namespace

TEST_CASE("LedgerStore - fresh database is uninitialized")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();

  auto const res = nest::LedgerStore{connection}.read(kJanuary);
  REQUIRE(res.has_value());
  CHECK(res->status == nest::LedgerStatus::Uninitialized);
  CHECK_FALSE(res->optStartMonth.has_value());
}

TEST_CASE("LedgerStore - setup writes ledger, first budget change and one audit record")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();

  auto store = nest::LedgerStore{connection};
  auto const res = store.setup(setupRequest(), kJanuary);
  REQUIRE(res.has_value());
  CHECK(res->status == nest::LedgerStatus::Active);
  REQUIRE(res->optEpoch.has_value());

  CHECK(nest::test::countRows(connection, "ledger") == 1);
  CHECK(nest::test::countRows(connection, "budget_change") == 1);
  CHECK(connection.execAndGet("SELECT amount FROM budget_change WHERE effective_month = '2027-01'").getInt64() ==
        100'000);
  CHECK(connection.execAndGet("SELECT count(*) FROM audit_log WHERE command = 'ledger.setup'").getInt() == 1);

  auto const readRes = store.read(kJanuary);
  REQUIRE(readRes.has_value());
  CHECK(readRes->optEpoch == res->optEpoch);
  CHECK(readRes->baseCurrency == nest::Currency::Jpy);
}

TEST_CASE("LedgerStore - setup stores and audits the base currency without scaling the budget")
{
  using enum nest::Currency;
  for (auto const& [currency, code] : {std::pair{Jpy, "JPY"},
                                       std::pair{Cny, "CNY"},
                                       std::pair{Usd, "USD"},
                                       std::pair{Eur, "EUR"},
                                       std::pair{Gbp, "GBP"}})
  {
    auto database = nest::test::TestDatabase{};
    auto& connection = database.connection();
    auto store = nest::LedgerStore{connection};
    auto request = setupRequest(100'000'000);
    request.baseCurrency = currency;
    auto const setup = store.setup(request, kDecember);
    REQUIRE(setup.has_value());
    CHECK(setup->baseCurrency == currency);
    auto const state = store.read(kJanuary);
    REQUIRE(state.has_value());
    CHECK(state->baseCurrency == currency);
    CHECK(connection.execAndGet("SELECT amount FROM budget_change").getInt64() == 100'000'000);
    CHECK(connection.execAndGet("SELECT after_json ->> 'baseCurrency' FROM audit_log WHERE command = 'ledger.setup'")
            .getString() == code);
  }
}

TEST_CASE("LedgerStore - a start month after the current month is not started")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();

  auto const res = nest::LedgerStore{connection}.setup(setupRequest(), kDecember);
  REQUIRE(res.has_value());
  CHECK(res->status == nest::LedgerStatus::NotStarted);
}

TEST_CASE("LedgerStore - second setup is a conflict and changes nothing")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();

  auto store = nest::LedgerStore{connection};
  REQUIRE(store.setup(setupRequest(), kJanuary).has_value());

  CHECK(codeOf(store.setup(setupRequest(200'000), kJanuary)) == nest::Error::Code::LedgerInitialized);
  CHECK(nest::test::countRows(connection, "budget_change") == 1);
  CHECK(nest::test::countRows(connection, "audit_log") == 1);
}

TEST_CASE("LedgerStore - an invalid month, budget or actor is an input error and writes nothing")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();

  auto invalidMonth = setupRequest();
  invalidMonth.startMonth = std::chrono::year{2027} / std::chrono::month{13};
  auto noActor = setupRequest();
  noActor.actor.clear();

  for (auto const& request : {invalidMonth, noActor, setupRequest(-1), setupRequest(nest::kMaxMonthlyBudget + 1)})
  {
    CHECK(codeOf(nest::LedgerStore{connection}.setup(request, kJanuary)) == nest::Error::Code::InvalidInput);
  }

  CHECK(nest::test::countRows(connection, "ledger") == 0);
}

TEST_CASE("LedgerStore - a failure on the final audit insert rolls back the ledger and budget rows")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();

  nest::test::failAuditInserts(connection);

  CHECK(codeOf(nest::LedgerStore{connection}.setup(setupRequest(), kJanuary)) == nest::Error::Code::Storage);
  CHECK(nest::test::countRows(connection, "ledger") == 0);
  CHECK(nest::test::countRows(connection, "budget_change") == 0);
}

TEST_CASE("LedgerStore - every ledger gets a distinct epoch")
{
  auto first = nest::test::TestDatabase{};
  auto second = nest::test::TestDatabase{};
  auto const firstRes = nest::LedgerStore{first.connection()}.setup(setupRequest(), kJanuary);
  auto const secondRes = nest::LedgerStore{second.connection()}.setup(setupRequest(), kJanuary);
  REQUIRE(firstRes.has_value());
  REQUIRE(secondRes.has_value());
  REQUIRE(firstRes->optEpoch.has_value());
  REQUIRE(secondRes->optEpoch.has_value());
  CHECK(*firstRes->optEpoch != *secondRes->optEpoch);
}
