// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/AuditHistory.h>

#include "SqliteError.h"
#include "SqliteValue.h"
#include <nest/Error.h>
#include <nest/LedgerStore.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <SQLiteCpp/VariadicBind.h>

#include <cstddef>
#include <cstdint>
#include <expected>
#include <limits>
#include <optional>

namespace nest
{
  namespace
  {
    constexpr std::size_t kAuditPageSize = 50;
  } // namespace

  Result<AuditPage> readAuditPage(SQLite::Database& connection,
                                  std::optional<std::int64_t> const optBeforeId,
                                  bool const includesRecording)
  {
    try
    {
      auto const snapshot = SQLite::Transaction{connection, SQLite::TransactionBehavior::DEFERRED};
      auto page = AuditPage{.optEpoch = detail::readEpoch(connection)};
      constexpr std::int32_t kEntityIdColumn = 4;
      constexpr std::int32_t kBeforeJsonColumn = 5;
      constexpr std::int32_t kAfterJsonColumn = 6;
      auto query = SQLite::Statement{
        connection,
        "SELECT id, at, actor, command, entity_id, before_json, after_json FROM audit_log WHERE id < ? "
        "AND (? OR command NOT IN ('expense.create', 'expense.abandon')) ORDER BY id DESC LIMIT ?"};
      SQLite::bind(query,
                   optBeforeId.value_or(std::numeric_limits<std::int64_t>::max()),
                   includesRecording ? 1 : 0,
                   static_cast<std::int64_t>(kAuditPageSize) + 1); // one more tells whether there are older ones

      while (query.executeStep())
      {
        if (page.entries.size() == kAuditPageSize)
        {
          page.hasOlder = true;
          break;
        }

        page.entries.push_back(AuditEntry{
          .id = query.getColumn(0).getInt64(),
          .at = query.getColumn(1).getString(),
          .actor = query.getColumn(2).getString(),
          .command = query.getColumn(3).getString(),
          .entityId = query.getColumn(kEntityIdColumn).getString(),
          .optBefore = detail::optionalText(query.getColumn(kBeforeJsonColumn)),
          .optAfter = detail::optionalText(query.getColumn(kAfterJsonColumn)),
        });
      }

      return page;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot read the audit log")};
    }
  }
} // namespace nest
