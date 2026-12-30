// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/BalanceProjection.h>

#include "LedgerFixture.h"
#include "TestSupport.h"
#include <nest/Error.h>

#include <catch2/catch_test_macros.hpp>

#include <chrono>
#include <cstdint>
#include <tuple>

using namespace std::chrono_literals;
using nest::test::codeOf;
using nest::test::LedgerFixture;

namespace
{
  constexpr auto kJanuary = 2027y / std::chrono::January;
  constexpr auto kJanuaryEnd = kJanuary / 31d;
  constexpr auto kFebruary = 2027y / std::chrono::February;
  constexpr auto kMarch = 2027y / std::chrono::March;
  constexpr auto kApril = 2027y / std::chrono::April;
} // namespace

TEST_CASE("projectBalance - months nobody visits still accumulate")
{
  auto ledger = LedgerFixture{kJanuary};
  constexpr auto kMidJanuary = kJanuary / 15d;
  constexpr std::int64_t kJanuarySpending = 80'000;
  ledger.spend(kJanuarySpending, kMidJanuary);
  auto const march = ledger.balance(kMarch, kApril);
  CHECK(march.base == 100'000);
  CHECK(march.carryover == 120'000);
  CHECK(march.available == 220'000);
  CHECK(march.spent == 0);
  CHECK(march.remaining == 220'000);
}

TEST_CASE("projectBalance - a budget change applies until the next one")
{
  auto ledger = LedgerFixture{kJanuary};
  auto& connection = ledger.connection();
  connection.exec("INSERT INTO budget_change VALUES ('2027-03', 120000, 'a', 'x')");
  CHECK(ledger.balance(kFebruary, kApril).base == 100'000);
  CHECK(ledger.balance(kMarch, kApril).base == 120'000);
  CHECK(ledger.balance(kApril, kApril).base == 120'000);
  CHECK(ledger.balance(kApril, kApril).remaining == 440'000);

  connection.exec("INSERT INTO budget_change VALUES ('2027-02', 120000, 'a', 'x')");
  CHECK(ledger.balance(kJanuary, kApril).remaining == 100'000);
  CHECK(ledger.balance(kFebruary, kApril).remaining == 220'000);
  CHECK(ledger.balance(kApril, kApril).remaining == 460'000);
}

TEST_CASE("projectBalance and projectTrend - an invalid change month cannot set next year's budget")
{
  auto ledger = LedgerFixture{kJanuary};
  auto& connection = ledger.connection();
  REQUIRE(connection.exec("INSERT INTO budget_change VALUES ('2027-13', 120000, 'a', 'x')") == 1);
  constexpr auto kNextJanuary = 2028y / std::chrono::January;

  CHECK(codeOf(nest::projectBalance(connection, kNextJanuary, kNextJanuary)) == nest::Error::Code::Storage);
  CHECK(codeOf(nest::projectTrend(connection, kNextJanuary)) == nest::Error::Code::Storage);
}

TEST_CASE("projectBalance - overspending carries over as a negative amount")
{
  auto ledger = LedgerFixture{kJanuary};
  constexpr std::int64_t kOverBudgetPurchase = 130'000;
  ledger.spend(kOverBudgetPurchase, kJanuaryEnd);
  CHECK(ledger.balance(kJanuary, kApril).remaining == -30'000);
  CHECK(ledger.balance(kFebruary, kApril).available == 70'000);
}

TEST_CASE("projectBalance - a refund counts in its own month, and deleting it lowers the balance")
{
  auto ledger = LedgerFixture{kJanuary};
  constexpr std::int64_t kPurchase = 10'000;
  constexpr auto kRefundDate = kFebruary / 5d;
  ledger.spend(kPurchase, kJanuaryEnd);
  ledger.spend(-kPurchase, kRefundDate);
  CHECK(ledger.balance(kJanuary, kApril).spent == 10'000);
  CHECK(ledger.balance(kFebruary, kApril).spent == -10'000);
  CHECK(ledger.balance(kFebruary, kApril).remaining == 200'000);

  ledger.connection().exec("UPDATE expense SET deleted_at = 'x' WHERE amount < 0");
  CHECK(ledger.balance(kFebruary, kApril).remaining == 190'000);
}

TEST_CASE("projectBalance - a ledger that has not started reports its start month")
{
  auto ledger = LedgerFixture{kMarch};
  auto const res = nest::projectBalance(ledger.connection(), kJanuary, kJanuary);
  REQUIRE(res.has_value());
  CHECK(res->startMonth == kMarch);
  CHECK_FALSE(res->optBalance.has_value());
}

TEST_CASE("projectBalance - sums beyond exact JSON integers are an internal error")
{
  auto ledger = LedgerFixture{kJanuary};
  ledger.spend(1, kJanuary / 1d);
  ledger.connection().exec("PRAGMA ignore_check_constraints = ON");

  for (auto const* amount : {"-9223372036854775807 - 1", "9223372036854775807", "9007199254740992"})
  {
    ledger.connection().exec(std::string{"UPDATE expense SET amount = "} + amount);

    for (auto const month : {kJanuary, kFebruary})
    {
      CHECK(codeOf(nest::projectBalance(ledger.connection(), month, kFebruary)) == nest::Error::Code::Internal);
    }
  }
}

TEST_CASE("projectBalance - safe sums can still put a single projected amount beyond the JSON limit")
{
  auto ledger = LedgerFixture{kJanuary};
  ledger.spend(-1, kJanuaryEnd);
  ledger.spend(1, kFebruary / 1d);
  auto& connection = ledger.connection();
  connection.exec("PRAGMA ignore_check_constraints = ON");
  connection.exec("UPDATE expense SET amount = 100000 - 9007199254740991 WHERE amount < 0");
  connection.exec("INSERT INTO adjustment (request_id, amount, reason, made_on, created_by, created_at, updated_by, "
                  "updated_at) VALUES ('r', -100001, 'savings', '2027-02-01', 'a', 't', 'a', 't')");

  constexpr std::int64_t kLimit = 9'007'199'254'740'991;
  auto const balance = ledger.balance(kFebruary, kFebruary);
  REQUIRE(balance.carryover == kLimit);
  REQUIRE(balance.available == kLimit - 1);
  REQUIRE(balance.remaining == kLimit - 2);

  SECTION("carryover")
  {
    connection.exec("UPDATE expense SET amount = amount - 1 WHERE amount < 0");
  }

  SECTION("available")
  {
    connection.exec("UPDATE adjustment SET amount = -99999");
  }

  SECTION("remaining")
  {
    connection.exec("UPDATE expense SET amount = -2 WHERE amount > 0");
  }

  CHECK(codeOf(nest::projectBalance(connection, kFebruary, kFebruary)) == nest::Error::Code::Internal);
}

TEST_CASE("projectTrend - each month has its own budget and spending")
{
  auto ledger = LedgerFixture{kJanuary};
  ledger.connection().exec("INSERT INTO budget_change VALUES ('2027-03', 120000, 'a', 'x')");
  ledger.spend(100, kJanuary / 1d);
  constexpr std::int64_t kSecondPurchase = 20;
  constexpr std::int64_t kRefund = -50;
  constexpr std::int64_t kDeletedPurchase = 7;
  constexpr auto kMarchEnd = kMarch / 31d;
  ledger.spend(kSecondPurchase, kJanuaryEnd);
  ledger.spend(kRefund, kMarch / 1d);
  ledger.spend(kDeletedPurchase, kMarchEnd);
  ledger.connection().exec("UPDATE expense SET deleted_at = 'x' WHERE amount = 7");

  auto const res = nest::projectTrend(ledger.connection(), kMarch);
  REQUIRE(res.has_value());
  REQUIRE(res->months.size() == 3);
  auto const& [january, february, march] = std::tie(res->months[0], res->months[1], res->months[2]);
  CHECK(january.month == kJanuary);
  CHECK(january.base == 100'000);
  CHECK(january.spent == 120);
  CHECK(february.month == kFebruary);
  CHECK(february.base == 100'000);
  CHECK(february.spent == 0);
  CHECK(march.month == kMarch);
  CHECK(march.base == 120'000);
  CHECK(march.spent == -50);
}

TEST_CASE("projectTrend - only the latest twelve months, with the budget from before them")
{
  auto ledger = LedgerFixture{kJanuary};
  ledger.connection().exec("INSERT INTO budget_change VALUES ('2027-02', 120000, 'a', 'x')");
  auto const lastMonth = 2028y / std::chrono::June;
  auto const res = nest::projectTrend(ledger.connection(), lastMonth);
  REQUIRE(res.has_value());
  REQUIRE(res->months.size() == 12);
  CHECK(res->months.front().month == 2027y / std::chrono::July);
  CHECK(res->months.front().base == 120'000);
  CHECK(res->months.back().month == lastMonth);
}

TEST_CASE("projectTrend - there is none before the ledger starts, and none out of range")
{
  auto ledger = LedgerFixture{kMarch};
  auto const res = nest::projectTrend(ledger.connection(), kJanuary);
  REQUIRE(res.has_value());
  CHECK(res->startMonth == kMarch);
  CHECK(res->months.empty());

  ledger.spend(1, kMarch / 1d);
  ledger.connection().exec("PRAGMA ignore_check_constraints = ON");
  ledger.connection().exec("UPDATE expense SET amount = 9007199254740992");
  CHECK(codeOf(nest::projectTrend(ledger.connection(), kMarch)) == nest::Error::Code::Internal);
}

TEST_CASE("Projections - a database without a ledger has none")
{
  auto database = nest::test::TestDatabase{};
  CHECK(codeOf(nest::projectBalance(database.connection(), kMarch, kMarch)) == nest::Error::Code::LedgerNotInitialized);
  CHECK(codeOf(nest::projectTrend(database.connection(), kMarch)) == nest::Error::Code::LedgerNotInitialized);
}

TEST_CASE("projectBalance - refuses months outside the ledger and changes nothing")
{
  auto ledger = LedgerFixture{kJanuary};
  auto const changesBefore = ledger.connection().getTotalChanges();

  for (auto const month : {2026y / std::chrono::December, kMarch})
  {
    CHECK(codeOf(nest::projectBalance(ledger.connection(), month, kFebruary)) == nest::Error::Code::InvalidInput);
  }

  ledger.balance(kApril, kApril);
  CHECK(ledger.connection().getTotalChanges() == changesBefore);
}
