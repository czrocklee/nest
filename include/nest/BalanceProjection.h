// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <SQLiteCpp/Database.h>

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace nest
{
  // One month's balance in the ledger's minor units (design §8.2).
  struct Balance final
  {
    std::int64_t base = 0;
    std::int64_t carryover = 0;
    std::int64_t adjusted = 0; // net of what was taken out
    std::int64_t available = 0;
    std::int64_t spent = 0; // net of refunds
    std::int64_t remaining = 0;
  };

  struct BalanceProjection final
  {
    std::string epoch{};
    std::chrono::year_month startMonth{};
    std::optional<Balance> optBalance{}; // empty while the ledger has not started
  };

  // What one month allowed and what it came to, in the ledger's minor units.
  struct MonthSpending final
  {
    std::chrono::year_month month{};
    std::int64_t base = 0;
    std::int64_t spent = 0; // net of refunds
  };

  struct SpendingTrend final
  {
    std::string epoch{};
    std::chrono::year_month startMonth{};
    std::vector<MonthSpending> months{}; // empty while the ledger has not started
  };

  inline constexpr auto kTrendLength = std::chrono::months{12};

  // Derives the balance from budget changes, adjustments and expenses in one
  // read snapshot, ledger status included; nothing derived is ever stored. The
  // caller holds the connection exclusively.
  Result<BalanceProjection> projectBalance(SQLite::Database& connection,
                                           std::chrono::year_month month,
                                           std::chrono::year_month currentMonth);

  // The latest months of the ledger up to the current one, kTrendLength at most,
  // the oldest first. Reads as projectBalance does.
  Result<SpendingTrend> projectTrend(SQLite::Database& connection, std::chrono::year_month currentMonth);
} // namespace nest
