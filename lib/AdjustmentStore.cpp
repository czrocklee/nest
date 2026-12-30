// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/AdjustmentStore.h>

#include "AuditLog.h"
#include "SqliteError.h"
#include <nest/Calendar.h>
#include <nest/Database.h>
#include <nest/Error.h>
#include <nest/LedgerStore.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <SQLiteCpp/VariadicBind.h>

#include <chrono>
#include <cstdint>
#include <expected>
#include <string>
#include <utility>

namespace nest
{
  struct AdjustmentRecord final
  {
    std::int64_t amount = 0;
    std::string reason{};
    std::string madeOn{};
    std::int64_t version = 0;
    bool deleted = false;
  };

  namespace
  {
    constexpr auto kSelect =
      "SELECT id, request_id, amount, reason, made_on, version, created_by, deleted_at FROM adjustment ";

    Result<Adjustment> readAdjustment(SQLite::Statement const& query)
    {
      constexpr std::int32_t kVersionColumn = 5;
      constexpr std::int32_t kCreatedByColumn = 6;
      constexpr std::int32_t kDeletedAtColumn = 7;
      auto const optMadeOn = parseDate(query.getColumn(4).getString());

      if (!optMadeOn)
      {
        return makeError(Error::Code::Storage, "adjustment.made_on is not a valid date");
      }

      return Adjustment{
        .id = query.getColumn(0).getInt64(),
        .requestId = query.getColumn(1).getString(),
        .content =
          {
            .amount = query.getColumn(2).getInt64(),
            .reason = query.getColumn(3).getString(),
            .madeOn = *optMadeOn,
          },
        .version = query.getColumn(kVersionColumn).getInt64(),
        .createdBy = query.getColumn(kCreatedByColumn).getString(),
        .optDeletedAt = detail::optionalText(query.getColumn(kDeletedAtColumn)),
      };
    }

    Result<Adjustment> readOne(SQLite::Statement& query)
    {
      if (!query.executeStep())
      {
        return makeError(Error::Code::NotFound, "there is no such adjustment");
      }

      return readAdjustment(query);
    }

    Result<Adjustment> readById(SQLite::Database const& connection, std::int64_t const id)
    {
      auto query = SQLite::Statement{connection, std::string{kSelect} + "WHERE id = ?"};
      query.bind(1, id);
      return readOne(query);
    }

    Result<Adjustment> readByRequest(SQLite::Database const& connection, std::string const& requestId)
    {
      auto query = SQLite::Statement{connection, std::string{kSelect} + "WHERE request_id = ?"};
      query.bind(1, requestId);
      return readOne(query);
    }

    AdjustmentRecord recordOf(Adjustment const& adjustment)
    {
      return {
        .amount = adjustment.content.amount,
        .reason = adjustment.content.reason,
        .madeOn = formatDate(adjustment.content.madeOn),
        .version = adjustment.version,
        .deleted = adjustment.optDeletedAt.has_value(),
      };
    }

    Result<Adjustment> change(SQLite::Database& connection,
                              std::int64_t const id,
                              std::int64_t const version,
                              Writer const& writer,
                              AdjustmentContent const* const replacement)
    {
      auto transaction = detail::LedgerWrite{connection, writer.actor, writer.writtenAt};
      auto const stateRes = LedgerStore{connection}.read(writer.currentMonth(), writer.epoch);

      if (!stateRes)
      {
        return std::unexpected{stateRes.error()};
      }

      if (auto const res = requireStarted(*stateRes); !res)
      {
        return std::unexpected{res.error()};
      }

      auto res = readById(connection, id);

      if (!res)
      {
        return res;
      }

      if (res->version != version || res->optDeletedAt)
      {
        return makeError(Error::Code::VersionConflict, "the adjustment has changed since it was read");
      }

      auto const before = recordOf(*res);
      auto const at = formatTimestamp(writer.writtenAt);

      if (replacement != nullptr)
      {
        if (auto const dateRes = requireEntryDate(*stateRes, replacement->madeOn, writer.today, "madeOn"); !dateRes)
        {
          return std::unexpected{dateRes.error()};
        }

        res->content = *replacement;
      }
      else
      {
        res->optDeletedAt = at;
      }

      ++res->version;

      auto const after = recordOf(*res);
      auto update = SQLite::Statement{connection,
                                      "UPDATE adjustment SET amount = ?, reason = ?, made_on = ?, version = ?, "
                                      "updated_by = ?, updated_at = ?, deleted_at = ? WHERE id = ?"};
      SQLite::bind(update, after.amount, after.reason, after.madeOn, after.version, writer.actor, at);
      constexpr std::int32_t kDeletedAtParameter = 7;
      constexpr std::int32_t kIdParameter = 8;
      detail::bindOptional(update, kDeletedAtParameter, res->optDeletedAt);
      update.bind(kIdParameter, id);
      update.exec();

      auto const audit = detail::AuditRecord<AdjustmentRecord>{
        .command = after.deleted ? "adjustment.delete" : "adjustment.update",
        .entityId = std::to_string(id),
        .optBefore = before,
        .optAfter = after,
      };
      return transaction.commit(audit, std::move(*res));
    }
  } // namespace

  AdjustmentStore::AdjustmentStore(SQLite::Database& connection) noexcept
    : _connection{connection}
  {
  }

  Result<LedgerList<Adjustment>> AdjustmentStore::list(std::chrono::year_month const month,
                                                       std::chrono::year_month const currentMonth) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};
      auto const epochRes = detail::epochForMonth(_connection, month, currentMonth);

      if (!epochRes)
      {
        return std::unexpected{epochRes.error()};
      }

      auto query = SQLite::Statement{_connection,
                                     std::string{kSelect} + "WHERE deleted_at IS NULL AND made_on BETWEEN ?1 || '-01' "
                                                            "AND ?1 || '-31' ORDER BY made_on DESC, id DESC"};
      query.bind(1, formatMonth(month));
      auto adjustments = LedgerList<Adjustment>{.optEpoch = *epochRes};

      while (query.executeStep())
      {
        auto adjustmentRes = readAdjustment(query);

        if (!adjustmentRes)
        {
          return std::unexpected{adjustmentRes.error()};
        }

        adjustments.rows.push_back(std::move(*adjustmentRes));
      }

      return adjustments;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot list adjustments")};
    }
  }

  Result<Adjustment> AdjustmentStore::find(std::int64_t const id) const
  {
    try
    {
      return readById(_connection, id);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot read an adjustment")};
    }
  }

  Result<Adjustment> AdjustmentStore::findByRequest(std::string const& requestId) const
  {
    try
    {
      return readByRequest(_connection, requestId);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot read an adjustment")};
    }
  }

  Result<Adjustment> AdjustmentStore::create(std::string const& requestId,
                                             AdjustmentContent const& content,
                                             Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.writtenAt};
      auto const stateRes = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch);

      if (!stateRes)
      {
        return std::unexpected{stateRes.error()};
      }

      // Before the date is checked: a replay may come on another day.
      auto storedRes = readByRequest(_connection, requestId);

      if (storedRes)
      {
        if (storedRes->optDeletedAt || storedRes->content != content || storedRes->createdBy != writer.actor)
        {
          return makeError(Error::Code::RequestIdConflict, "this requestId was already used");
        }

        return storedRes;
      }

      if (storedRes.error().code != Error::Code::NotFound)
      {
        return storedRes;
      }

      if (auto const res = requireEntryDate(*stateRes, content.madeOn, writer.today, "madeOn"); !res)
      {
        return std::unexpected{res.error()};
      }

      auto created = Adjustment{.requestId = requestId, .content = content, .version = 1, .createdBy = writer.actor};
      auto record = recordOf(created);
      auto insert = SQLite::Statement{_connection,
                                      "INSERT INTO adjustment (request_id, amount, reason, made_on, created_by, "
                                      "created_at, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?5, ?6)"};
      SQLite::bind(insert,
                   requestId,
                   record.amount,
                   record.reason,
                   record.madeOn,
                   writer.actor,
                   formatTimestamp(writer.writtenAt));
      insert.exec();
      created.id = _connection.getLastInsertRowid();

      auto const audit = detail::AuditRecord<AdjustmentRecord>{
        .command = "adjustment.create",
        .entityId = std::to_string(created.id),
        .optAfter = std::move(record),
      };

      return transaction.commit(audit, std::move(created));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot add an adjustment")};
    }
  }

  Result<Adjustment> AdjustmentStore::update(std::int64_t const id,
                                             std::int64_t const version,
                                             AdjustmentContent const& content,
                                             Writer const& writer)
  {
    try
    {
      return change(_connection, id, version, writer, &content);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot change an adjustment")};
    }
  }

  Result<Adjustment> AdjustmentStore::remove(std::int64_t const id, std::int64_t const version, Writer const& writer)
  {
    try
    {
      return change(_connection, id, version, writer, nullptr);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot delete an adjustment")};
    }
  }
} // namespace nest
