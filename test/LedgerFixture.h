// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include "TestSupport.h"
#include <nest/BalanceProjection.h>
#include <nest/ExpenseStore.h>
#include <nest/LedgerStore.h>

#include <chrono>
#include <cstdint>
#include <format>
#include <optional>
#include <stdexcept>
#include <string>

namespace nest::test
{
  constexpr auto kActor = "a@example.test";
  constexpr auto kOtherActor = "b@example.test";

  inline std::string requestId(int const n)
  {
    return std::format("00000000-0000-4000-8000-{:012}", n);
  }

  // A ledger set up from startMonth on a throwaway database.
  class LedgerFixture final
  {
  public:
    explicit LedgerFixture(std::chrono::year_month const startMonth, Currency const currency = Currency::Jpy)
    {
      auto const res = LedgerStore{connection()}.setup(
        LedgerSetupRequest{
          .startMonth = startMonth, .initialBudget = 100'000, .actor = kActor, .baseCurrency = currency},
        startMonth);

      if (!res)
      {
        throw std::runtime_error{res.error().message};
      }

      _epoch = *res->optEpoch;
    }

    SQLite::Database& connection() { return _database.connection(); }
    std::string const& epoch() const noexcept { return _epoch; }

    // Who asks for a write on this day, from a page of this ledger.
    Writer writer(std::chrono::year_month_day const today, std::string const& actor = kActor) const
    {
      return {.actor = actor, .epoch = _epoch, .at = std::chrono::sys_days{today}, .today = today};
    }

    Balance balance(std::chrono::year_month const month, std::chrono::year_month const currentMonth)
    {
      auto const res = projectBalance(connection(), month, currentMonth);

      if (!res)
      {
        throw std::runtime_error{res.error().message};
      }

      return res->optBalance.value();
    }

    Result<ExpenseCreation> create(ExpenseDraft const& draft,
                                   std::chrono::year_month_day const today,
                                   std::string const& actor = kActor,
                                   std::optional<ExchangeRate> const& optRate = {})
    {
      return ExpenseStore{connection()}.create(draft, writer(today, actor), optRate);
    }

    Result<std::optional<Expense>> abandon(std::string const& id,
                                           std::chrono::year_month_day const today,
                                           std::string const& actor = kActor)
    {
      return ExpenseStore{connection()}.abandon(id, writer(today, actor));
    }

    Result<Expense> update(std::int64_t const id,
                           ExpenseUpdate const& change,
                           std::chrono::year_month_day const today,
                           std::string const& actor = kActor,
                           std::optional<ExchangeRate> const& optRate = {})
    {
      return ExpenseStore{connection()}.update(id, change, writer(today, actor), optRate);
    }

    Result<Expense> remove(std::int64_t const id, std::int64_t const version, std::chrono::year_month_day const today)
    {
      return ExpenseStore{connection()}.setDeleted(id, version, true, writer(today, kOtherActor));
    }

    Result<Expense> restore(std::int64_t const id, std::int64_t const version, std::chrono::year_month_day const today)
    {
      return ExpenseStore{connection()}.setDeleted(id, version, false, writer(today));
    }

    void spend(std::int64_t const amount, std::chrono::year_month_day const date)
    {
      auto const res = create(
        ExpenseDraft{.requestId = requestId(++_count), .amount = amount, .categoryId = 1, .spentOn = date}, date);

      if (!res)
      {
        throw std::runtime_error{res.error().message};
      }
    }

  private:
    TestDatabase _database{};
    std::string _epoch{};
    int _count = 1000;
  };
} // namespace nest::test
