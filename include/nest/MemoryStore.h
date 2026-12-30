// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <SQLiteCpp/Database.h>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace nest
{
  struct Writer;

  inline constexpr std::size_t kMaxMemoryLength = 500;
  inline constexpr std::size_t kMaxEventTitleLength = 64;

  struct MonthMemory final
  {
    std::string month{};
    std::string text{};
    std::int64_t version = 0;
  };

  struct LifeEvent final
  {
    std::string id{};
    std::string title{};
    std::string note{};
    std::string startsOn{};
    std::string endsOn{};
    std::int64_t version = 0;

    bool operator==(LifeEvent const&) const = default;
  };

  struct MemoryMonth final
  {
    std::string month{};
    std::int64_t count = 0;
    std::int64_t amount = 0;
  };

  struct EventTotal final
  {
    std::string eventId{};
    std::int64_t count = 0;
    std::int64_t amount = 0;
  };

  struct Anniversary final
  {
    std::string spentOn{};
    std::optional<std::string> optMerchant{};
    std::string note{};
    std::optional<std::string> optEventId{};
    std::int64_t amount = 0;
  };

  struct Memories final
  {
    std::string epoch{};
    std::vector<MonthMemory> notes{};
    std::vector<LifeEvent> events{};
    std::vector<MemoryMonth> months{};
    std::vector<EventTotal> totals{};
    std::optional<Anniversary> optAnniversary{};
  };

  // Callers hold the connection exclusively (Database::exclusive) for the
  // lifetime of a MemoryStore.
  class MemoryStore final
  {
  public:
    explicit MemoryStore(SQLite::Database& connection) noexcept;

    Result<Memories> list(std::chrono::year_month_day today) const;

    // Only the record being edited, for a version conflict. A deleted event is absent.
    Result<std::optional<MonthMemory>> findMonth(std::string const& month) const;
    Result<std::optional<LifeEvent>> findEvent(std::string const& id) const;

    // Version zero creates. Clearing a note leaves a versioned, empty note;
    // deleting an event closes its ID permanently. Texts and IDs are checked by
    // the caller.
    Result<MonthMemory> putMonth(MonthMemory const& memory, Writer const& writer);
    Result<LifeEvent> putEvent(LifeEvent const& event, Writer const& writer);
    Result<LifeEvent> removeEvent(std::string const& id, std::int64_t version, Writer const& writer);

  private:
    SQLite::Database& _connection;
  };
} // namespace nest
