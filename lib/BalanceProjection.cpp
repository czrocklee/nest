// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/BalanceProjection.h>

#include "SqliteError.h"
#include <nest/Calendar.h>
#include <nest/Error.h>
#include <nest/LedgerStore.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <expected>
#include <iterator>
#include <map>
#include <string>
#include <tuple>

namespace nest
{
  namespace
  {
    // Largest integer a JSON number carries exactly in the browser (§7.1).
    constexpr std::int64_t kMaxExactInteger = (std::int64_t{1} << 53) - 1;

    bool isExact(std::int64_t const value) noexcept
    {
      return value >= -kMaxExactInteger && value <= kMaxExactInteger;
    }

    std::unexpected<Error> outOfRange()
    {
      return makeError(Error::Code::Internal, "a cumulative amount is out of range");
    }

    // What a table with a date column holds before the month or in it.
    struct NetAmounts final
    {
      std::int64_t before = 0;
      std::int64_t within = 0;
    };

    // Two disjoint ranges of the spent_on index. Adjustments have no such
    // index, so split those sums in one scan instead.
    constexpr auto kSpending =
      "SELECT (SELECT coalesce(sum(amount), 0) FROM expense WHERE deleted_at IS NULL AND spent_on < ?1 || '-01'), "
      "(SELECT coalesce(sum(amount), 0) FROM expense WHERE deleted_at IS NULL "
      "AND spent_on BETWEEN ?1 || '-01' AND ?1 || '-31')";
    constexpr auto kAdjustments = "SELECT coalesce(sum(amount) FILTER (WHERE made_on < ?1 || '-01'), 0), "
                                  "coalesce(sum(amount) FILTER (WHERE made_on >= ?1 || '-01'), 0) "
                                  "FROM adjustment WHERE deleted_at IS NULL AND made_on <= ?1 || '-31'";

    NetAmounts netAmounts(SQLite::Database const& connection, char const* const sql, std::string const& month)
    {
      auto query = SQLite::Statement{connection, sql};
      query.bind(1, month);
      std::ignore = query.executeStep();
      return {.before = query.getColumn(0).getInt64(), .within = query.getColumn(1).getInt64()};
    }

    // Monthly amounts by the month they apply from.
    using BudgetChanges = std::map<std::chrono::year_month, std::int64_t>;

    Result<BudgetChanges> readBudgetChanges(SQLite::Database const& connection)
    {
      auto changes = BudgetChanges{};
      auto query = SQLite::Statement{connection, "SELECT effective_month, amount FROM budget_change"};

      while (query.executeStep())
      {
        auto const optMonth = parseMonth(query.getColumn(0).getString());

        if (!optMonth)
        {
          return makeError(Error::Code::Storage, "budget_change.effective_month is not a valid month");
        }

        changes.emplace(*optMonth, query.getColumn(1).getInt64());
      }

      return changes;
    }

    // Setup makes the first change, in the first month.
    std::int64_t budgetOf(BudgetChanges const& changes, std::chrono::year_month const month)
    {
      auto const it = changes.upper_bound(month);
      return it == changes.begin() ? 0 : std::prev(it)->second;
    }
  } // namespace

  Result<BalanceProjection> projectBalance(SQLite::Database& connection,
                                           std::chrono::year_month const month,
                                           std::chrono::year_month const currentMonth)
  {
    try
    {
      auto const snapshot = SQLite::Transaction{connection, SQLite::TransactionBehavior::DEFERRED};
      auto const stateRes = LedgerStore{connection}.read(currentMonth);

      if (!stateRes)
      {
        return std::unexpected{stateRes.error()};
      }

      if (!stateRes->optEpoch || !stateRes->optStartMonth)
      {
        return makeError(Error::Code::LedgerNotInitialized, "the ledger has not been set up");
      }

      if (stateRes->status == LedgerStatus::NotStarted)
      {
        return BalanceProjection{.epoch = *stateRes->optEpoch, .startMonth = *stateRes->optStartMonth};
      }

      auto const startMonthRes = requireLedgerMonth(*stateRes, month, currentMonth);

      if (!startMonthRes)
      {
        return std::unexpected{startMonthRes.error()};
      }

      auto const changesRes = readBudgetChanges(connection);

      if (!changesRes)
      {
        return std::unexpected{changesRes.error()};
      }

      auto balance = Balance{.base = budgetOf(*changesRes, month)};

      for (auto cursor = *startMonthRes; cursor < month; cursor += std::chrono::months{1})
      {
        balance.carryover += budgetOf(*changesRes, cursor);
      }

      auto const text = formatMonth(month);
      auto const spent = netAmounts(connection, kSpending, text);
      auto const adjusted = netAmounts(connection, kAdjustments, text);
      balance.spent = spent.within;
      balance.adjusted = adjusted.within;

      // Checked before use: only then can the sums below not overflow.
      if (!isExact(spent.before) || !isExact(spent.within) || !isExact(adjusted.before) || !isExact(adjusted.within))
      {
        return outOfRange();
      }

      balance.carryover += adjusted.before - spent.before;
      balance.available = balance.base + balance.carryover + balance.adjusted;
      balance.remaining = balance.available - balance.spent;

      if (!isExact(balance.carryover) || !isExact(balance.available) || !isExact(balance.remaining))
      {
        return outOfRange();
      }

      return BalanceProjection{.epoch = *stateRes->optEpoch, .startMonth = *startMonthRes, .optBalance = balance};
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot compute the balance")};
    }
  }

  Result<SpendingTrend> projectTrend(SQLite::Database& connection, std::chrono::year_month const currentMonth)
  {
    try
    {
      auto const snapshot = SQLite::Transaction{connection, SQLite::TransactionBehavior::DEFERRED};
      auto const stateRes = LedgerStore{connection}.read(currentMonth);

      if (!stateRes)
      {
        return std::unexpected{stateRes.error()};
      }

      if (!stateRes->optEpoch || !stateRes->optStartMonth)
      {
        return makeError(Error::Code::LedgerNotInitialized, "the ledger has not been set up");
      }

      auto trend = SpendingTrend{.epoch = *stateRes->optEpoch, .startMonth = *stateRes->optStartMonth};

      if (stateRes->status == LedgerStatus::NotStarted)
      {
        return trend;
      }

      auto const changesRes = readBudgetChanges(connection);

      if (!changesRes)
      {
        return std::unexpected{changesRes.error()};
      }

      auto query = SQLite::Statement{connection,
                                     "SELECT coalesce(sum(amount), 0) FROM expense WHERE deleted_at IS NULL "
                                     "AND spent_on BETWEEN ?1 || '-01' AND ?1 || '-31'"};

      for (auto month = std::max(trend.startMonth, currentMonth - kTrendLength + std::chrono::months{1});
           month <= currentMonth;
           month += std::chrono::months{1})
      {
        query.bind(1, formatMonth(month));
        std::ignore = query.executeStep();
        auto const spent = query.getColumn(0).getInt64();
        query.reset();

        if (!isExact(spent))
        {
          return outOfRange();
        }

        trend.months.push_back({.month = month, .base = budgetOf(*changesRes, month), .spent = spent});
      }

      return trend;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot compute the trend")};
    }
  }
} // namespace nest
