// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Database.h>

#include "SqliteError.h"
#include <nest/Error.h>
#include <nest/Migration.h>

#include <SQLiteCpp/Database.h>
#include <SQLiteCpp/Exception.h>
#include <fcntl.h>
#include <sqlite3.h>
#include <sys/stat.h>
#include <unistd.h>

#include <chrono>
#include <cstdint>
#include <expected>
#include <filesystem>
#include <format>
#include <memory>
#include <optional>
#include <thread>

namespace nest
{
  namespace
  {
    constexpr std::int32_t kBusyTimeoutMs = 5000;
    constexpr auto kBootstrapTimeout = std::chrono::seconds{10};
    constexpr auto kBootstrapRetryDelay = std::chrono::milliseconds{25};

    // A ledger must survive the process: reject SQLite's temporary (""),
    // in-memory, and URI forms, all of which would "succeed" without a file.
    Result<> validateDatabasePath(std::filesystem::path const& path)
    {
      auto const& text = path.native();

      if (text.contains('\0'))
      {
        return makeError(Error::Code::InvalidInput, "database path contains a NUL byte");
      }

      if (text.empty() || text == ":memory:" || text.starts_with("file:"))
      {
        return makeError(
          Error::Code::InvalidInput, std::format("database path '{}' is not a persistent file path", text));
      }

      return {};
    }
  } // namespace

  namespace detail
  {
    Result<> bootstrap(SQLite::Database& connection)
    {
      auto const kindRes = inspectDatabase(connection);

      if (!kindRes)
      {
        return std::unexpected{kindRes.error()};
      }

      // OPEN_READWRITE can fall back to read-only, and an existing WAL file still reports "wal".
      if (::sqlite3_db_readonly(connection.getHandle(), "main") != 0)
      {
        return makeError(Error::Code::Storage, "the database is read-only");
      }

      try
      {
        connection.exec("PRAGMA foreign_keys = ON");

        // WAL persists in the file. An empty snapshot may have become a foreign
        // database, so let migration recheck it under the write lock first.
        if (*kindRes == DatabaseKind::Empty)
        {
          if (auto const res = migrateToLatest(connection); !res)
          {
            return res;
          }
        }

        // journal_mode reports the resulting mode instead of failing, so
        // check what it returns.
        if (auto const mode = connection.execAndGet("PRAGMA journal_mode = WAL").getString(); mode != "wal")
        {
          return makeError(Error::Code::Storage, std::format("cannot enable WAL (journal mode is '{}')", mode));
        }
      }
      catch (SQLite::Exception const& exception)
      {
        return std::unexpected{sqliteError(exception, "cannot configure connection")};
      }

      return {};
    }
  } // namespace detail

  Result<std::unique_ptr<Database>> Database::open(std::filesystem::path const& path)
  {
    if (auto const res = validateDatabasePath(path); !res)
    {
      return std::unexpected{res.error()};
    }

    // Reserve a missing file exclusively, readable by its owner alone; SQLite gives
    // the WAL files the same mode. Whether we created it or lost a race, the
    // read-only open below must succeed before we can proceed.
    // NOLINTNEXTLINE(cppcoreguidelines-pro-type-vararg): only open() takes the mode with O_EXCL.
    if (auto const fd = ::open(path.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, S_IRUSR | S_IWUSR); fd != -1)
    {
      ::close(fd);
    }

    // Keep the inspector alive past any rejected writer so SQLite cannot
    // checkpoint a foreign WAL when closing the last writable connection.
    auto optInspector = std::optional<SQLite::Database>{};
    auto databasePtr = std::unique_ptr<Database>{};
    auto const tryBootstrap = [&] -> Result<>
    {
      if (!databasePtr)
      {
        try
        {
          auto& inspector = optInspector.emplace(path.native(), SQLite::OPEN_READONLY, kBusyTimeoutMs);

          if (auto const res = inspectDatabase(inspector); !res)
          {
            return std::unexpected{res.error()};
          }

          databasePtr = std::unique_ptr<Database>{new Database{path}};
        }
        catch (SQLite::Exception const& exception)
        {
          return std::unexpected{detail::sqliteError(exception, "cannot open database connection")};
        }
      }

      return detail::bootstrap(databasePtr->_connection);
    };

    // SQLite skips the busy handler when waiting could deadlock (a connection
    // holding a read lock that needs to write, as switching a fresh file to WAL
    // does), so contention during bootstrap is retried as a whole. Every step
    // re-reads state, and nothing here performs a ledger write.
    auto const deadline = std::chrono::steady_clock::now() + kBootstrapTimeout;

    while (true)
    {
      auto const res = tryBootstrap();

      if (res)
      {
        return databasePtr;
      }

      if (res.error().code != Error::Code::Busy || std::chrono::steady_clock::now() >= deadline)
      {
        return makeError(res.error().code, std::format("cannot open '{}': {}", path.native(), res.error().message));
      }

      std::this_thread::sleep_for(kBootstrapRetryDelay);
    }
  }

  Database::Database(std::filesystem::path const& path)
    : _connection{path.native(), SQLite::OPEN_READWRITE, kBusyTimeoutMs}
  {
  }
} // namespace nest
