// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include "TestSupport.h"
#include <nest/BalanceProjection.h>
#include <nest/Currency.h>
#include <nest/Error.h>
#include <nest/ExpenseStore.h>
#include <nest/LedgerStore.h>

#include <SQLiteCpp/Database.h>

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>

namespace nest::test
{
  inline constexpr auto kActor = "a@example.test";
  inline constexpr auto kOtherActor = "b@example.test";

  std::string requestId(std::int32_t n);

  // A ledger set up from startMonth on a throwaway database.
  class LedgerFixture final
  {
  public:
    explicit LedgerFixture(std::chrono::year_month startMonth, Currency currency = Currency::Jpy);

    SQLite::Database& connection() { return _database.connection(); }
    std::string const& epoch() const noexcept { return _epoch; }

    // Who asks for a write on this day, from a page of this ledger.
    Writer writer(std::chrono::year_month_day today, std::string const& actor = kActor) const;

    // The same from a page that shows the ledger before a restore.
    Writer staleWriter(std::chrono::year_month_day today) const;

    Balance balance(std::chrono::year_month month, std::chrono::year_month currentMonth);

    Result<ExpenseCreation> create(ExpenseDraft const& draft,
                                   std::chrono::year_month_day today,
                                   std::string const& actor = kActor,
                                   std::optional<ExchangeRate> const& optRate = {});
    Result<std::optional<Expense>> abandon(std::string const& id,
                                           std::chrono::year_month_day today,
                                           std::string const& actor = kActor);
    Result<Expense> update(std::int64_t id,
                           ExpenseUpdate const& change,
                           std::chrono::year_month_day today,
                           std::string const& actor = kActor,
                           std::optional<ExchangeRate> const& optRate = {});
    Result<Expense> remove(std::int64_t id,
                           std::int64_t version,
                           std::chrono::year_month_day today,
                           std::string const& actor = kActor);
    Result<Expense> restore(std::int64_t id, std::int64_t version, std::chrono::year_month_day today);

    void spend(std::int64_t amount, std::chrono::year_month_day date);

  private:
    TestDatabase _database{};
    std::string _epoch{};
    std::int32_t _count = 1000;
  };
} // namespace nest::test
