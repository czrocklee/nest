// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Calendar.h>
#include <nest/Error.h>

#include <SQLiteCpp/Database.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <SQLiteCpp/VariadicBind.h>
#include <glaze/glaze.hpp>

#include <chrono>
#include <format>
#include <optional>
#include <string>

namespace nest::detail
{
  // What a command did to one entity: its state before and after, either of them
  // empty when there was none, and the side effects.
  template<typename State, typename Extra = State>
  struct AuditRecord final
  {
    std::string command{};
    std::string entityId{};
    std::optional<State> optBefore{};
    std::optional<State> optAfter{};
    std::optional<Extra> optExtra{};
  };

  // A business command can commit only with its audit record (§7.4).
  // Replays and refusals return without committing.
  class LedgerWrite final
  {
  public:
    LedgerWrite(SQLite::Database& connection, std::string const& actor, std::chrono::sys_seconds const at)
      : _connection{connection}
      , _transaction{connection, SQLite::TransactionBehavior::IMMEDIATE}
      , _actor{actor}
      , _at{at}
    {
    }

    template<typename State, typename Extra, typename T>
    Result<T> commit(AuditRecord<State, Extra> const& record, T result)
    {
      auto insert = SQLite::Statement{_connection,
                                      "INSERT INTO audit_log (at, actor, command, entity_id, before_json, after_json, "
                                      "extra_json) VALUES (?, ?, ?, ?, ?, ?, ?)"};
      SQLite::bind(insert, formatTimestamp(_at), _actor, record.command, record.entityId);
      auto const bindJson = [&](int const index, auto const& optValue)
      {
        if (!optValue)
        {
          return true;
        }

        auto const json = glz::write_json(*optValue);
        if (!json)
        {
          return false;
        }

        insert.bind(index, *json);
        return true;
      };

      if (!bindJson(5, record.optBefore) || !bindJson(6, record.optAfter) || !bindJson(7, record.optExtra))
      {
        return makeError(Error::Code::Internal, std::format("cannot serialize the audit record of {}", record.command));
      }

      insert.exec();
      _transaction.commit();
      return result;
    }

  private:
    SQLite::Database& _connection;
    SQLite::Transaction _transaction;
    std::string _actor;
    std::chrono::sys_seconds _at;
  };
} // namespace nest::detail
