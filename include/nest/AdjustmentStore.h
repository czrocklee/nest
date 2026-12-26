// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>
#include <nest/LedgerStore.h>

#include <SQLiteCpp/Database.h>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace nest
{
  inline constexpr std::int64_t kMaxAdjustment = 100'000'000;
  inline constexpr std::size_t kMaxReasonLength = 64;

  // Money put into the ledger, or taken out of it when negative, beside the
  // monthly budget. It is not spending. Texts and limits are checked by the
  // caller.
  struct AdjustmentContent final
  {
    std::int64_t amount = 0;
    std::string reason{};
    std::chrono::year_month_day madeOn{};

    bool operator==(AdjustmentContent const&) const = default;
  };

  struct Adjustment final
  {
    std::int64_t id = 0;
    std::string requestId{};
    AdjustmentContent content{};
    std::int64_t version = 0;
    std::string createdBy{};
    std::optional<std::string> optDeletedAt{};
  };

  // Callers hold the connection exclusively (Database::exclusive) for the
  // lifetime of an AdjustmentStore.
  class AdjustmentStore final
  {
  public:
    explicit AdjustmentStore(SQLite::Database& connection) noexcept;

    // Those of one month that are not deleted, latest first.
    Result<std::vector<Adjustment>> list(std::chrono::year_month month, std::chrono::year_month currentMonth) const;

    // Whatever its state; NotFound without one.
    Result<Adjustment> find(std::int64_t id) const;
    Result<Adjustment> findByRequest(std::string const& requestId) const;

    // Every write commits with its audit record. Dates are those an entry may
    // have (P5, design §8.1).

    // The same request again returns what it created. RequestIdConflict when
    // that is no longer as this request wants it.
    Result<Adjustment> create(std::string const& requestId, AdjustmentContent const& content, Writer const& writer);

    // VersionConflict unless it still has this version and is not deleted.
    Result<Adjustment> update(std::int64_t id,
                              std::int64_t version,
                              AdjustmentContent const& content,
                              Writer const& writer);
    Result<Adjustment> remove(std::int64_t id, std::int64_t version, Writer const& writer);

  private:
    SQLite::Database& _connection;
  };
} // namespace nest
