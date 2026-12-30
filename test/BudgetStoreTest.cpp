// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/BudgetStore.h>

#include "LedgerFixture.h"
#include "TestSupport.h"
#include <nest/Calendar.h>
#include <nest/Error.h>
#include <nest/LedgerStore.h>

#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>
#include <sqlite3.h>

#include <chrono>
#include <cstdint>
#include <optional>
#include <ranges>
#include <string>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using nest::BudgetEdit;
using nest::BudgetStore;
using nest::Error;
using nest::test::codeOf;
using nest::test::kOtherActor;
using nest::test::LedgerFixture;

namespace
{
  constexpr auto kDecember = 2026y / std::chrono::December;
  constexpr auto kJanuary = 2027y / std::chrono::January;
  constexpr auto kFebruary = 2027y / std::chrono::February;
  constexpr auto kMarch = 2027y / std::chrono::March;
  constexpr auto kApril = 2027y / std::chrono::April;
  constexpr std::int64_t kRaisedBudget = 120'000;
  constexpr std::int64_t kReducedBudget = 90'000;

  nest::Result<nest::BudgetChanges> apply(LedgerFixture& ledger,
                                          BudgetEdit const& edit,
                                          std::chrono::year_month const currentMonth = kApril)
  {
    constexpr auto kEditDay = 10d;
    return BudgetStore{ledger.connection()}.apply(
      edit, currentMonth, ledger.writer(currentMonth / kEditDay, kOtherActor), [&] { return currentMonth; });
  }

  // Applies the edit at the revision the budget has now.
  void change(LedgerFixture& ledger, std::chrono::year_month const month, std::optional<std::int64_t> const optAmount)
  {
    auto const budgetRes = BudgetStore{ledger.connection()}.read();
    REQUIRE(budgetRes.has_value());
    REQUIRE(apply(ledger, {.month = month, .optAmount = optAmount, .expectedRevision = budgetRes->revision}));
  }

  std::vector<std::pair<std::string, std::int64_t>> changesOf(LedgerFixture& ledger)
  {
    auto const res = BudgetStore{ledger.connection()}.read();
    REQUIRE(res.has_value());
    return res->changes |
           std::views::transform([](auto const& item) { return std::pair{item.effectiveMonth, item.amount}; }) |
           std::ranges::to<std::vector>();
  }
} // namespace

TEST_CASE("BudgetStore - a change in February lasts until the one in March")
{
  auto ledger = LedgerFixture{kJanuary};
  change(ledger, kMarch, kRaisedBudget);
  auto const edit = BudgetEdit{.month = kFebruary, .optAmount = 120'000, .expectedRevision = 2};
  auto const previewRes = BudgetStore{ledger.connection()}.preview(edit, ledger.epoch(), kFebruary);
  REQUIRE(previewRes.has_value());
  CHECK(previewRes->asOfMonth == kFebruary);
  CHECK(previewRes->affectedFrom == kFebruary);
  CHECK(previewRes->optAffectedUntil == kMarch);
  CHECK(previewRes->deltaBase == 20'000);
  CHECK(previewRes->deltaRemainingAsOf == 20'000);

  REQUIRE(apply(ledger, edit).has_value());
  CHECK(changesOf(ledger) == std::vector<std::pair<std::string, std::int64_t>>{
                               {"2027-01", 100'000}, {"2027-02", 120'000}, {"2027-03", 120'000}});
}

TEST_CASE("BudgetStore - a preview stops at the first of several later changes")
{
  auto ledger = LedgerFixture{kJanuary};
  constexpr std::int64_t kMarchBudget = 130'000;
  change(ledger, kMarch, kMarchBudget);
  change(ledger, kApril, kReducedBudget);
  auto const edit = BudgetEdit{.month = kFebruary, .optAmount = 120'000, .expectedRevision = 3};
  auto const previewRes = BudgetStore{ledger.connection()}.preview(edit, ledger.epoch(), kApril);
  REQUIRE(previewRes.has_value());
  CHECK(previewRes->optAffectedUntil == kMarch);
  CHECK(previewRes->deltaRemainingAsOf == 20'000);
}

TEST_CASE("BudgetStore - a preview is what the edit then does, in every month")
{
  struct Case final
  {
    std::chrono::year_month month{};
    std::optional<std::int64_t> optAmount{};
  };

  for (auto const& [month, optAmount] : {
         Case{.month = kJanuary, .optAmount = 0},
         Case{.month = kJanuary, .optAmount = 130'000},
         Case{.month = kFebruary, .optAmount = 90'000},
         Case{.month = kMarch, .optAmount = 150'000},
         Case{.month = kMarch, .optAmount = std::nullopt},
         Case{.month = kApril, .optAmount = 70'000},
         Case{.month = 2027y / std::chrono::June, .optAmount = 70'000},
       })
  {
    for (auto const asOf : {kJanuary, kFebruary, kMarch, kApril})
    {
      auto ledger = LedgerFixture{kJanuary};
      change(ledger, kMarch, kRaisedBudget);
      constexpr std::int64_t kFebruarySpending = 30'000;
      ledger.spend(kFebruarySpending, kFebruary / 3d);
      auto const edit = BudgetEdit{.month = month, .optAmount = optAmount, .expectedRevision = 2};
      auto const before = ledger.balance(asOf, kApril);
      auto const previewRes = BudgetStore{ledger.connection()}.preview(edit, ledger.epoch(), asOf);
      REQUIRE(previewRes.has_value());
      REQUIRE(apply(ledger, edit, asOf).has_value());
      auto const after = ledger.balance(asOf, kApril);
      INFO(nest::formatMonth(month) << " as of " << nest::formatMonth(asOf));
      CHECK(after.remaining - before.remaining == previewRes->deltaRemainingAsOf);

      auto const isAffected =
        asOf >= previewRes->affectedFrom && (!previewRes->optAffectedUntil || asOf < *previewRes->optAffectedUntil);
      CHECK(after.base - before.base == (isAffected ? previewRes->deltaBase : 0));
    }
  }
}

TEST_CASE("BudgetStore - an old form is refused after the change was recreated or another one added")
{
  auto ledger = LedgerFixture{kJanuary};
  change(ledger, kMarch, kRaisedBudget);
  auto const old = BudgetEdit{.month = kMarch, .optAmount = 125'000, .expectedRevision = 2};

  SECTION("deleted and recreated")
  {
    change(ledger, kMarch, std::nullopt);
    change(ledger, kMarch, kReducedBudget);
  }

  SECTION("another month added")
  {
    change(ledger, kApril, kReducedBudget);
  }

  auto const before = changesOf(ledger);
  auto const audits = nest::test::countRows(ledger.connection(), "audit_log");
  auto const store = BudgetStore{ledger.connection()};
  CHECK(codeOf(apply(ledger, old)) == Error::Code::BudgetRevisionConflict);
  CHECK(codeOf(store.preview(old, ledger.epoch(), kApril)) == Error::Code::BudgetRevisionConflict);
  CHECK(changesOf(ledger) == before);
  CHECK(nest::test::countRows(ledger.connection(), "audit_log") == audits);
}

TEST_CASE("BudgetStore - an edit the ledger does not allow writes nothing")
{
  auto ledger = LedgerFixture{kJanuary};

  for (auto const& [edit, code] : {
         std::pair{BudgetEdit{.month = kDecember, .optAmount = 1, .expectedRevision = 1}, Error::Code::InvalidInput},
         std::pair{BudgetEdit{.month = kDecember, .expectedRevision = 1}, Error::Code::InvalidInput},
         std::pair{BudgetEdit{.month = kJanuary, .expectedRevision = 1}, Error::Code::InvalidInput},
         std::pair{BudgetEdit{.month = kMarch, .expectedRevision = 1}, Error::Code::NotFound},
         std::pair{BudgetEdit{.month = kMarch, .optAmount = -1, .expectedRevision = 1}, Error::Code::InvalidInput},
         std::pair{BudgetEdit{.month = kMarch, .optAmount = nest::kMaxMonthlyBudget + 1, .expectedRevision = 1},
                   Error::Code::InvalidInput},
       })
  {
    CAPTURE(nest::formatMonth(edit.month), edit.optAmount);
    CHECK(codeOf(apply(ledger, edit)) == code);
  }

  auto store = BudgetStore{ledger.connection()};
  auto const edit = BudgetEdit{.month = kMarch, .optAmount = 1, .expectedRevision = 1};
  auto const writer = ledger.writer(kApril / 10d);
  CHECK(codeOf(store.apply(edit, kMarch, writer, [] { return kApril; })) == Error::Code::PreviewStale);

  // The epoch comes first, whatever else is wrong.
  auto const staleRes = store.apply({.month = kMarch, .optAmount = 1, .expectedRevision = 7},
                                    kMarch,
                                    ledger.staleWriter(kApril / 10d),
                                    [] { return kApril; });
  CHECK(codeOf(staleRes) == Error::Code::LedgerRestored);

  CHECK(changesOf(ledger).size() == 1);
  CHECK(store.read().value().revision == 1);
  CHECK(nest::test::countRows(ledger.connection(), "audit_log") == 1);
}

TEST_CASE("BudgetStore - the preview can expire while waiting for another writer")
{
  auto ledger = LedgerFixture{kJanuary};
  auto& connection = ledger.connection();
  auto store = BudgetStore{connection};
  auto const edit = BudgetEdit{.month = kMarch, .optAmount = kRaisedBudget, .expectedRevision = 1};
  auto const writer = ledger.writer(kMarch / 31d);
  REQUIRE(store.preview(edit, ledger.epoch(), kMarch).has_value());

  auto const month = [&connection]
  { return ::sqlite3_txn_state(connection.getHandle(), "main") == SQLITE_TXN_WRITE ? kApril : kMarch; };
  CHECK(codeOf(store.apply(edit, kMarch, writer, month)) == Error::Code::PreviewStale);
  CHECK(store.read().value().revision == 1);
  CHECK(nest::test::countRows(connection, "audit_log") == 1);
}

TEST_CASE("BudgetStore - an invalid stored month cannot supply a preview or a changed budget")
{
  auto ledger = LedgerFixture{kJanuary};
  auto& connection = ledger.connection();
  auto const store = BudgetStore{connection};
  REQUIRE(connection.exec("INSERT INTO budget_change VALUES ('2027-03', 120000, 'a', 'x'), "
                          "('2027-13', 90000, 'a', 'x')") == 2);
  constexpr auto kNextJanuary = 2028y / std::chrono::January;
  auto edit = BudgetEdit{.month = kNextJanuary, .optAmount = kRaisedBudget, .expectedRevision = 1};

  CHECK(codeOf(store.read()) == Error::Code::Storage);
  CHECK(codeOf(store.preview(edit, "another", kNextJanuary)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.preview(edit, ledger.epoch(), kNextJanuary)) == Error::Code::Storage);
  edit.expectedRevision = 2;
  CHECK(codeOf(store.preview(edit, ledger.epoch(), kNextJanuary)) == Error::Code::BudgetRevisionConflict);
  auto const april = BudgetEdit{.month = kApril, .optAmount = kRaisedBudget, .expectedRevision = 1};
  CHECK(codeOf(store.preview(april, ledger.epoch(), kApril)) == Error::Code::Storage);

  auto const february = BudgetEdit{.month = kFebruary, .optAmount = kRaisedBudget, .expectedRevision = 1};
  auto const audits = nest::test::countRows(connection, "audit_log");
  CHECK(codeOf(apply(ledger, february)) == Error::Code::Storage);
  CHECK(nest::test::countRows(connection, "budget_change WHERE effective_month = '2027-02'") == 0);
  CHECK(connection.execAndGet("SELECT budget_revision FROM ledger").getInt64() == 1);
  CHECK(nest::test::countRows(connection, "audit_log") == audits);
}

TEST_CASE("BudgetStore - every edit has one audit record with both states and revisions")
{
  auto ledger = LedgerFixture{kJanuary};
  change(ledger, kMarch, kRaisedBudget);
  change(ledger, kMarch, kReducedBudget);
  change(ledger, kMarch, std::nullopt);
  auto query = SQLite::Statement{
    ledger.connection(),
    "SELECT command || ' ' || entity_id || ' ' || actor || ' ' || coalesce(before_json, '-') || ' ' || "
    "coalesce(after_json, '-') || ' ' || extra_json FROM audit_log WHERE command LIKE 'budget.%' ORDER BY id"};
  auto records = std::vector<std::string>{};

  while (query.executeStep())
  {
    records.push_back(query.getColumn(0).getString());
  }

  CHECK(
    records ==
    std::vector<std::string>{
      R"(budget.put 2027-03 b@example.test - {"effectiveMonth":"2027-03","amount":120000} {"revisionBefore":1,"revisionAfter":2})",
      R"(budget.put 2027-03 b@example.test {"effectiveMonth":"2027-03","amount":120000} {"effectiveMonth":"2027-03","amount":90000} {"revisionBefore":2,"revisionAfter":3})",
      R"(budget.delete 2027-03 b@example.test {"effectiveMonth":"2027-03","amount":90000} - {"revisionBefore":3,"revisionAfter":4})"});
}

TEST_CASE("BudgetStore - a failure on the audit insert rolls the edit back")
{
  auto ledger = LedgerFixture{kJanuary};
  nest::test::failAuditInserts(ledger.connection());
  auto const res = apply(ledger, {.month = kMarch, .optAmount = 1, .expectedRevision = 1});
  REQUIRE_FALSE(res.has_value());
  CHECK(changesOf(ledger).size() == 1);
  CHECK(BudgetStore{ledger.connection()}.read().value().revision == 1);
}

TEST_CASE("BudgetStore - the budget of a ledger that has not started can be prepared")
{
  auto ledger = LedgerFixture{kMarch};
  auto const edit = BudgetEdit{.month = kMarch, .optAmount = 130'000, .expectedRevision = 1};
  auto const previewRes = BudgetStore{ledger.connection()}.preview(edit, ledger.epoch(), kJanuary);
  REQUIRE(previewRes.has_value());
  CHECK(previewRes->deltaBase == 30'000);
  CHECK(previewRes->deltaRemainingAsOf == 0);
  CHECK(apply(ledger, edit, kJanuary).has_value());
}

TEST_CASE("BudgetStore - a database without a ledger has no budget")
{
  auto database = nest::test::TestDatabase{};
  CHECK(codeOf(BudgetStore{database.connection()}.read()) == Error::Code::LedgerNotInitialized);
}

TEST_CASE("BudgetStore - a deletion previewed in an earlier month is stale")
{
  auto ledger = LedgerFixture{kJanuary};
  change(ledger, kMarch, kRaisedBudget);
  auto const before = changesOf(ledger);
  auto const auditsBefore = nest::test::countRows(ledger.connection(), "audit_log");
  auto store = BudgetStore{ledger.connection()};
  auto const removal = BudgetEdit{.month = kMarch, .expectedRevision = 2};
  auto const writer = ledger.writer(kApril / 10d);

  auto const month = [] { return kApril; };
  CHECK(codeOf(store.apply(removal, kMarch, writer, month)) == Error::Code::PreviewStale);
  CHECK(changesOf(ledger) == before);
  CHECK(nest::test::countRows(ledger.connection(), "audit_log") == auditsBefore);

  // The same deletion, previewed this month, is applied.
  REQUIRE(store.apply(removal, kApril, writer, month).has_value());
  CHECK(changesOf(ledger).size() == before.size() - 1);
}
