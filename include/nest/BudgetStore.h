// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <SQLiteCpp/Database.h>

#include <chrono>
#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace nest
{
  struct Writer;

  // From this month on the monthly budget is amount, until the next change.
  struct BudgetChange final
  {
    std::string effectiveMonth{};
    std::int64_t amount = 0;
    std::string setBy{};
    std::string setAt{};
  };

  struct BudgetChanges final
  {
    std::int64_t revision = 0;
    std::vector<BudgetChange> changes{}; // by month; the first is the start month
  };

  // Sets the change of this month, or deletes it when there is no amount.
  struct BudgetEdit final
  {
    std::chrono::year_month month{};
    std::optional<std::int64_t> optAmount{};
    std::int64_t expectedRevision = 0;
  };

  // What an edit would do (design §8.1, P2 preview).
  struct BudgetPreview final
  {
    std::chrono::year_month asOfMonth{};
    std::chrono::year_month affectedFrom{};
    std::optional<std::chrono::year_month> optAffectedUntil{}; // exclusive; empty without a later change
    std::int64_t deltaBase = 0;                                // for every affected month
    std::int64_t deltaRemainingAsOf = 0;
  };

  // Callers hold the connection exclusively (Database::exclusive) for the
  // lifetime of a BudgetStore.
  class BudgetStore final
  {
  public:
    explicit BudgetStore(SQLite::Database& connection) noexcept;

    Result<BudgetChanges> read(std::optional<std::string_view> optExpectedEpoch = {}) const;

    // Both refuse a stale epoch first, then a stale revision
    // (BudgetRevisionConflict), then an edit the ledger does not allow.
    Result<BudgetPreview> preview(BudgetEdit const& edit,
                                  std::string_view epoch,
                                  std::chrono::year_month currentMonth) const;

    // Writes the edit, the next revision and the audit record in one
    // transaction. PreviewStale when the preview was made in another month:
    // monthAtWrite tells the month once the write lock is held.
    Result<BudgetChanges> apply(BudgetEdit const& edit,
                                std::chrono::year_month expectedAsOfMonth,
                                Writer const& writer,
                                std::function<std::chrono::year_month()> const& monthAtWrite);

  private:
    SQLite::Database& _connection;
  };
} // namespace nest
