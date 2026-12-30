// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/MemoryStore.h>

#include "AuditLog.h"
#include "SqliteError.h"
#include <nest/Calendar.h>
#include <nest/Database.h>
#include <nest/Error.h>
#include <nest/LedgerStore.h>
#include <nest/Uuid.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <SQLiteCpp/VariadicBind.h>
#include <glaze/util/parse.hpp>

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <expected>
#include <optional>
#include <string>
#include <string_view>

namespace nest
{
  namespace
  {
    constexpr std::int64_t kMaxExactInteger = (std::int64_t{1} << 53) - 1;
    constexpr auto kSelectMemory = "SELECT month, text, version FROM month_memory ";
    constexpr auto kSelectEvent = "SELECT id, title, note, starts_on, ends_on, version, deleted_at FROM life_event ";

    bool isValidText(std::string_view const text, std::ptrdiff_t const maxLength)
    {
      // SQLite's length() stops at NUL. In valid UTF-8 each non-continuation byte starts a code point.
      auto const startsCodePoint = [](unsigned char const byte)
      {
        constexpr std::uint32_t kPrefixMask = 0xC0U;
        constexpr std::uint32_t kContinuationPrefix = 0x80U;
        return (byte & kPrefixMask) != kContinuationPrefix;
      };
      return !text.contains('\0') && glz::validate_utf8(text.data(), text.size()) &&
             std::ranges::count_if(text, startsCodePoint) <= maxLength;
    }

    MonthMemory readMemory(SQLite::Statement const& query)
    {
      return {
        .month = query.getColumn(0).getString(),
        .text = query.getColumn(1).getString(),
        .version = query.getColumn(2).getInt64(),
      };
    }

    LifeEvent readEvent(SQLite::Statement const& query)
    {
      constexpr std::int32_t kVersionColumn = 5;
      return {
        .id = query.getColumn(0).getString(),
        .title = query.getColumn(1).getString(),
        .note = query.getColumn(2).getString(),
        .startsOn = query.getColumn(3).getString(),
        .endsOn = query.getColumn(4).getString(),
        .version = query.getColumn(kVersionColumn).getInt64(),
      };
    }

    Result<std::optional<LifeEvent>> eventBefore(SQLite::Database const& connection,
                                                 std::string const& id,
                                                 std::int64_t const version)
    {
      if (!isCanonicalUuid(id) || version < 0 || version >= kMaxExactInteger)
      {
        return makeError(Error::Code::InvalidInput, "invalid event ID or version");
      }

      auto query = SQLite::Statement{connection, std::string{kSelectEvent} + "WHERE id = ?"};
      query.bind(1, id);
      constexpr std::int32_t kDeletedAtColumn = 6;
      auto optEvent = query.executeStep() ? std::optional{readEvent(query)} : std::nullopt;

      if (optEvent ? (!query.getColumn(kDeletedAtColumn).isNull() || optEvent->version != version) : version != 0)
      {
        return makeError(Error::Code::VersionConflict, "the event has changed since it was read");
      }

      return optEvent;
    }

    bool isInRange(std::int64_t const count, std::int64_t const amount)
    {
      return count <= kMaxExactInteger && amount >= -kMaxExactInteger && amount <= kMaxExactInteger;
    }

    Result<> readSpending(SQLite::Database const& connection, Memories& memories)
    {
      auto months = SQLite::Statement{connection,
                                      "SELECT substr(spent_on, 1, 7) AS month, count(*), sum(amount) "
                                      "FROM expense WHERE deleted_at IS NULL GROUP BY month ORDER BY month"};

      while (months.executeStep())
      {
        auto const count = months.getColumn(1).getInt64();
        auto const amount = months.getColumn(2).getInt64();

        if (!isInRange(count, amount))
        {
          return makeError(Error::Code::Internal, "a monthly total is out of range");
        }

        memories.months.push_back({.month = months.getColumn(0).getString(), .count = count, .amount = amount});
      }

      auto totals = SQLite::Statement{connection,
                                      "SELECT event_id, count(*), sum(amount) FROM expense "
                                      "WHERE deleted_at IS NULL AND event_id IS NOT NULL "
                                      "GROUP BY event_id ORDER BY event_id"};

      while (totals.executeStep())
      {
        auto const count = totals.getColumn(1).getInt64();
        auto const amount = totals.getColumn(2).getInt64();

        if (!isInRange(count, amount))
        {
          return makeError(Error::Code::Internal, "an event total is out of range");
        }

        memories.totals.push_back({.eventId = totals.getColumn(0).getString(), .count = count, .amount = amount});
      }

      return {};
    }

    std::optional<Anniversary> anniversary(SQLite::Database const& connection, std::chrono::year_month_day const today)
    {
      auto query = SQLite::Statement{connection,
                                     "SELECT spent_on, merchant, note, event_id, amount FROM expense "
                                     "WHERE deleted_at IS NULL AND (note <> '' OR event_id IS NOT NULL) "
                                     "AND spent_on < ?1 AND substr(spent_on, 6) = substr(?1, 6) "
                                     "ORDER BY spent_on DESC, event_id IS NOT NULL DESC, id DESC LIMIT 1"};
      query.bind(1, formatDate(today));

      if (!query.executeStep())
      {
        return std::nullopt;
      }

      return Anniversary{
        .spentOn = query.getColumn(0).getString(),
        .optMerchant = detail::optionalText(query.getColumn(1)),
        .note = query.getColumn(2).getString(),
        .optEventId = detail::optionalText(query.getColumn(3)),
        .amount = query.getColumn(4).getInt64(),
      };
    }
  } // namespace

  MemoryStore::MemoryStore(SQLite::Database& connection) noexcept
    : _connection{connection}
  {
  }

  Result<Memories> MemoryStore::list(std::chrono::year_month_day const today) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};
      auto const currentMonth = today.year() / today.month();
      auto const epochRes = detail::epochForMonth(_connection, currentMonth, currentMonth);

      if (!epochRes)
      {
        return std::unexpected{epochRes.error()};
      }

      auto memories = Memories{.epoch = *epochRes};
      auto notes = SQLite::Statement{_connection, std::string{kSelectMemory} + "ORDER BY month"};

      while (notes.executeStep())
      {
        memories.notes.push_back(readMemory(notes));
      }

      auto events = SQLite::Statement{
        _connection, std::string{kSelectEvent} + "WHERE deleted_at IS NULL ORDER BY starts_on DESC, id"};

      while (events.executeStep())
      {
        memories.events.push_back(readEvent(events));
      }

      if (auto const res = readSpending(_connection, memories); !res)
      {
        return std::unexpected{res.error()};
      }

      memories.optAnniversary = anniversary(_connection, today);
      return memories;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot list memories")};
    }
  }

  Result<std::optional<MonthMemory>> MemoryStore::findMonth(std::string const& month) const
  {
    try
    {
      auto query = SQLite::Statement{_connection, std::string{kSelectMemory} + "WHERE month = ?"};
      query.bind(1, month);
      return query.executeStep() ? std::optional{readMemory(query)} : std::nullopt;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot read a monthly note")};
    }
  }

  Result<std::optional<LifeEvent>> MemoryStore::findEvent(std::string const& id) const
  {
    try
    {
      auto query = SQLite::Statement{_connection, std::string{kSelectEvent} + "WHERE id = ? AND deleted_at IS NULL"};
      query.bind(1, id);
      return query.executeStep() ? std::optional{readEvent(query)} : std::nullopt;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot read an event")};
    }
  }

  Result<MonthMemory> MemoryStore::putMonth(MonthMemory const& memory, Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.writtenAt};
      auto const stateRes = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch);

      if (!stateRes)
      {
        return std::unexpected{stateRes.error()};
      }

      auto const optMonth = parseMonth(memory.month);

      if (!optMonth || !isValidText(memory.text, kMaxMemoryLength) || memory.version < 0 ||
          memory.version >= kMaxExactInteger)
      {
        return makeError(Error::Code::InvalidInput, "invalid month, text or version for a monthly note");
      }

      if (auto const res = requireLedgerMonth(*stateRes, *optMonth, writer.currentMonth()); !res)
      {
        return std::unexpected{res.error()};
      }

      auto const beforeRes = findMonth(memory.month);

      if (!beforeRes)
      {
        return std::unexpected{beforeRes.error()};
      }

      auto const& optBefore = *beforeRes;

      if (memory.version != (optBefore ? optBefore->version : 0))
      {
        return makeError(Error::Code::VersionConflict, "the monthly note has changed since it was read");
      }

      if (optBefore && optBefore->text == memory.text)
      {
        return memory;
      }

      auto after = memory;
      ++after.version;
      auto save = SQLite::Statement{_connection,
                                    optBefore ? "UPDATE month_memory SET text = ?, version = ? WHERE month = ?"
                                              : "INSERT INTO month_memory (text, version, month) VALUES (?, ?, ?)"};
      SQLite::bind(save, after.text, after.version, after.month);
      save.exec();
      auto const audit = detail::AuditRecord<MonthMemory>{
        .command = "memory.put",
        .entityId = memory.month,
        .optBefore = optBefore,
        .optAfter = after,
      };
      return transaction.commit(audit, after);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot save a monthly note")};
    }
  }

  Result<LifeEvent> MemoryStore::putEvent(LifeEvent const& event, Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.writtenAt};
      auto const startRes = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch).and_then(requireStarted);

      if (!startRes)
      {
        return std::unexpected{startRes.error()};
      }

      auto const optStart = parseDate(event.startsOn);
      auto const optEnd = parseDate(event.endsOn);

      if (!optStart || !optEnd || *optStart < *startRes / 1 || *optEnd < *optStart)
      {
        return makeError(Error::Code::InvalidInput, "invalid event date range");
      }

      if (event.title.empty() || !isValidText(event.title, kMaxEventTitleLength) ||
          !isValidText(event.note, kMaxMemoryLength))
      {
        return makeError(Error::Code::InvalidInput, "invalid event title or note");
      }

      auto const beforeRes = eventBefore(_connection, event.id, event.version);

      if (!beforeRes)
      {
        return std::unexpected{beforeRes.error()};
      }

      if (*beforeRes == event)
      {
        return event;
      }

      auto after = event;
      ++after.version;
      auto save = SQLite::Statement{
        _connection,
        *beforeRes ? "UPDATE life_event SET title = ?, note = ?, starts_on = ?, ends_on = ?, version = ? WHERE id = ?"
                   : "INSERT INTO life_event (title, note, starts_on, ends_on, version, id) VALUES (?, ?, ?, ?, ?, ?)"};
      SQLite::bind(save, after.title, after.note, after.startsOn, after.endsOn, after.version, after.id);
      save.exec();
      auto const audit = detail::AuditRecord<LifeEvent>{
        .command = "event.put",
        .entityId = event.id,
        .optBefore = *beforeRes,
        .optAfter = after,
      };
      return transaction.commit(audit, after);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot save an event")};
    }
  }

  Result<LifeEvent> MemoryStore::removeEvent(std::string const& id, std::int64_t const version, Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.writtenAt};
      auto const startRes = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch).and_then(requireStarted);

      if (!startRes)
      {
        return std::unexpected{startRes.error()};
      }

      if (version == 0)
      {
        return makeError(Error::Code::InvalidInput, "deleting an event requires a positive version");
      }

      auto const beforeRes = eventBefore(_connection, id, version);

      if (!beforeRes)
      {
        return std::unexpected{beforeRes.error()};
      }

      if (!*beforeRes)
      {
        return makeError(Error::Code::VersionConflict, "the event has changed since it was read");
      }

      // A deleted expense can be restored with its link intact.
      auto linked = SQLite::Statement{_connection, "SELECT 1 FROM expense WHERE event_id = ? LIMIT 1"};
      linked.bind(1, id);

      if (linked.executeStep())
      {
        return makeError(Error::Code::InvalidInput, "an expense is linked to this event");
      }

      auto after = **beforeRes;
      ++after.version;
      auto remove = SQLite::Statement{_connection, "UPDATE life_event SET deleted_at = ?, version = ? WHERE id = ?"};
      SQLite::bind(remove, formatTimestamp(writer.writtenAt), after.version, id);
      remove.exec();
      auto const audit =
        detail::AuditRecord<LifeEvent>{.command = "event.delete", .entityId = id, .optBefore = *beforeRes};
      return transaction.commit(audit, after);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot delete an event")};
    }
  }
} // namespace nest
