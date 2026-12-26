// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Database.h>

#include "SqliteError.h"
#include <nest/Migration.h>

#include <SQLiteCpp/Exception.h>

#include <chrono>
#include <format>
#include <thread>

namespace nest
{
  namespace
  {
    constexpr int kBusyTimeoutMs = 5000;
    constexpr auto kBootstrapDeadline = std::chrono::seconds{10};
    constexpr auto kBootstrapRetryDelay = std::chrono::milliseconds{25};

    // A ledger must survive the process: reject SQLite's temporary (""),
    // in-memory, and URI forms, all of which would "succeed" without a file.
    Result<> validateDatabasePath(std::filesystem::path const& path)
    {
      auto const text = path.string();

      if (text.empty() || text == ":memory:" || text.starts_with("file:"))
      {
        return makeError(
          Error::Code::InvalidInput, std::format("database path '{}' is not a persistent file path", text));
      }

      return {};
    }

    // Identify first, change second: a file is switched to WAL or migrated
    // only after inspectDatabase() has accepted it as empty or as Nest's.
    Result<> bootstrap(SQLite::Database& connection)
    {
      auto const kindRes = inspectDatabase(connection);

      if (!kindRes)
      {
        return std::unexpected(kindRes.error());
      }

      try
      {
        // journal_mode reports the resulting mode instead of failing, so
        // check what it returns.
        if (auto const mode = connection.execAndGet("PRAGMA journal_mode = WAL").getString(); mode != "wal")
        {
          return makeError(Error::Code::Storage, std::format("cannot enable WAL (journal mode is '{}')", mode));
        }

        connection.exec("PRAGMA foreign_keys = ON");
      }
      catch (SQLite::Exception const& exception)
      {
        return std::unexpected(detail::sqliteError(exception, "cannot configure connection"));
      }

      if (*kindRes == DatabaseKind::Empty)
      {
        return migrateToLatest(connection);
      }

      return {};
    }
  } // namespace

  Result<std::unique_ptr<Database>> Database::open(std::filesystem::path const& path)
  {
    if (auto const res = validateDatabasePath(path); !res)
    {
      return std::unexpected(res.error());
    }

    auto database = std::unique_ptr<Database>{};

    try
    {
      database.reset(new Database{path});
    }
    catch (SQLite::Exception const& exception)
    {
      return makeError(Error::Code::Storage, std::format("cannot open '{}': {}", path.string(), exception.what()));
    }

    // SQLite skips the busy handler when waiting could deadlock (a connection
    // holding a read lock that needs to write, as switching a fresh file to WAL
    // does), so contention during bootstrap is retried as a whole. Every step
    // re-reads state, and nothing here performs a ledger write.
    auto const deadline = std::chrono::steady_clock::now() + kBootstrapDeadline;

    while (true)
    {
      auto const res = bootstrap(database->_connection);

      if (res)
      {
        return database;
      }

      if (res.error().code != Error::Code::Busy || std::chrono::steady_clock::now() >= deadline)
      {
        return makeError(res.error().code, std::format("cannot open '{}': {}", path.string(), res.error().message));
      }

      std::this_thread::sleep_for(kBootstrapRetryDelay);
    }
  }

  Database::Database(std::filesystem::path const& path)
    : _connection{path.string(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE, kBusyTimeoutMs}
  {
  }
} // namespace nest
