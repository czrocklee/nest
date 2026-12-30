// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Currency.h>
#include <nest/Error.h>

#include <SQLiteCpp/Database.h>

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace nest
{
  enum class LedgerStatus : std::uint8_t
  {
    Uninitialized,
    NotStarted,
    Active,
  };

  struct LedgerState final
  {
    LedgerStatus status = LedgerStatus::Uninitialized;
    std::optional<std::chrono::year_month> optStartMonth{};
    std::optional<std::string> optEpoch{};
    Currency baseCurrency = Currency::Jpy;
    std::int64_t lastAuditId = 0; // all commands, in the same snapshot as the epoch
  };

  // Even an empty list belongs to the epoch of its read snapshot. Only a
  // database that has not been set up yet has no epoch.
  template<typename Row>
  struct LedgerList final
  {
    std::optional<std::string> optEpoch{};
    std::vector<Row> rows{};
  };

  // Who asks for a write, from which page and when.
  struct Writer final
  {
    std::string actor{};
    std::string epoch{};
    std::chrono::sys_seconds writtenAt{};
    std::chrono::year_month_day today{}; // that instant in the household's calendar

    std::chrono::year_month currentMonth() const { return today.year() / today.month(); }
  };

  struct LedgerSetupRequest final
  {
    std::chrono::year_month startMonth{};
    std::int64_t initialBudget = 0;
    std::string actor{};
    std::chrono::sys_seconds requestedAt{};
    Currency baseCurrency = Currency::Jpy;
  };

  // Preconditions over a state read in the caller's own transaction, so what
  // they establish still holds when the caller goes on to read or write.

  // The start month of a ledger that has begun; LedgerNotInitialized or
  // LedgerNotStarted otherwise.
  Result<std::chrono::year_month> requireStarted(LedgerState const& state);

  // requireStarted, and month lies between the start month and currentMonth.
  Result<std::chrono::year_month> requireLedgerMonth(LedgerState const& state,
                                                     std::chrono::year_month month,
                                                     std::chrono::year_month currentMonth);

  // requireStarted, and date is one an entry may have (P5, design §8.1). The
  // refusal calls it by the name of its field.
  Result<> requireEntryDate(LedgerState const& state,
                            std::chrono::year_month_day date,
                            std::chrono::year_month_day today,
                            std::string_view field);

  inline constexpr std::int64_t kMaxMonthlyBudget = 100'000'000;

  // Largest safe integer for ledger values sent as JSON numbers (§7.1).
  inline constexpr std::int64_t kMaxExactInteger = (std::int64_t{1} << 53) - 1;

  constexpr bool isExact(std::int64_t const value) noexcept
  {
    return value >= -kMaxExactInteger && value <= kMaxExactInteger;
  }

  // Callers hold the connection exclusively (Database::exclusive) for the
  // lifetime of a LedgerStore.
  class LedgerStore final
  {
  public:
    explicit LedgerStore(SQLite::Database& connection) noexcept;

    Result<LedgerState> read(std::chrono::year_month currentMonth) const;

    // The same for a page that was loaded under this epoch (design §7.3 step 3):
    // LedgerNotInitialized, or LedgerRestored when the ledger has another one.
    Result<LedgerState> read(std::chrono::year_month currentMonth, std::string_view epoch) const;
    Result<LedgerState> read(Writer const& writer) const;

    // Writes the ledger row (with a fresh epoch), the first budget change, and
    // the ledger.setup audit record in one transaction.
    Result<LedgerState> setup(LedgerSetupRequest const& request, std::chrono::year_month currentMonth);

  private:
    SQLite::Database& _connection;
  };

  std::string_view ledgerStatusName(LedgerStatus status) noexcept;
} // namespace nest

namespace nest::detail
{
  Result<> requireCategory(SQLite::Database const& connection, std::int64_t categoryId);
  std::optional<std::string> readEpoch(SQLite::Database const& connection);

  // LedgerNotInitialized without an epoch; LedgerRestored, which names the
  // current one, when another was expected.
  Result<> requireEpoch(std::optional<std::string> const& optEpoch, std::optional<std::string_view> optExpected = {});
  Result<std::string> epochForMonth(SQLite::Database& connection,
                                    std::chrono::year_month month,
                                    std::chrono::year_month currentMonth);
} // namespace nest::detail
