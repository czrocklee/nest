// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>
#include <nest/LedgerStore.h>

#include <SQLiteCpp/Database.h>

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace nest
{
  // An expense that comes every month, known by its category and merchant. The
  // page reminds the members of it until an entry of both is in the month; the
  // ledger itself never records one (design §7.8).
  struct BillContent final
  {
    std::int64_t categoryId = 0;
    std::string merchant{};
    std::optional<std::int64_t> optAmount{}; // nothing when it differs each month
    std::optional<std::chrono::year_month> optSkippedMonth{};
  };

  struct Bill final
  {
    std::int64_t id = 0;
    BillContent content{};
    bool isRecorded = false; // in the month it was listed for
  };

  // Callers hold the connection exclusively (Database::exclusive) for the
  // lifetime of a BillStore. Every write commits with its audit record and
  // returns the list after it. Doing one again changes nothing more, so none
  // needs a requestId or a version: the last one counts.
  class BillStore final
  {
  public:
    explicit BillStore(SQLite::Database& connection) noexcept;

    Result<std::vector<Bill>> list(std::chrono::year_month month) const;
    Result<std::optional<Bill>> find(std::int64_t id, std::chrono::year_month month) const;

    // Adds the bill, or replaces the one of this category and merchant. Texts
    // and limits are checked by the caller.
    Result<std::vector<Bill>> put(BillContent const& content, Writer const& writer);
    Result<std::vector<Bill>> remove(std::int64_t id, Writer const& writer);

  private:
    SQLite::Database& _connection;
  };
} // namespace nest
