// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Database.h>

#include <SQLiteCpp/Database.h>
#include <catch2/catch_test_macros.hpp>

#include <cstdlib>
#include <filesystem>
#include <memory>
#include <random>
#include <stdexcept>
#include <string>

namespace nest::test
{
  template<typename T>
  Error::Code codeOf(Result<T> const& res)
  {
    REQUIRE_FALSE(res.has_value());
    return res.error().code;
  }

  class TempDirectory final
  {
  public:
    TempDirectory()
    {
      auto const* const root = std::getenv("TEST_TMPDIR");
      _path = root != nullptr && *root != '\0' ? std::filesystem::path{root} : std::filesystem::temp_directory_path();
      _path /= "nest-test-" + std::to_string(std::random_device{}());
      std::filesystem::create_directories(_path);
    }

    TempDirectory(TempDirectory const&) = delete;
    TempDirectory& operator=(TempDirectory const&) = delete;
    TempDirectory(TempDirectory&&) = delete;
    TempDirectory& operator=(TempDirectory&&) = delete;

    ~TempDirectory()
    {
      auto ec = std::error_code{};
      std::filesystem::remove_all(_path, ec);
    }

    std::filesystem::path const& path() const noexcept { return _path; }

  private:
    std::filesystem::path _path;
  };

  // A migrated database on a throwaway file.
  class TestDatabase final
  {
  public:
    TestDatabase()
    {
      auto databaseRes = Database::open(_directory.path() / "nest.sqlite");

      if (!databaseRes)
      {
        throw std::runtime_error{databaseRes.error().message};
      }

      _databasePtr = std::move(*databaseRes);
    }

    // Tests using this are single-threaded, so the lock need not be held.
    SQLite::Database& connection()
    {
      return _databasePtr->exclusive([](SQLite::Database& connection) -> SQLite::Database& { return connection; });
    }

  private:
    TempDirectory _directory{};
    std::unique_ptr<Database> _databasePtr;
  };

  inline void failAuditInserts(SQLite::Database& connection)
  {
    connection.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'injected'); END");
  }

  inline std::string rowsAndAuditCount(SQLite::Database& connection,
                                       std::string const& table,
                                       std::string const& columns)
  {
    return connection
      .execAndGet("SELECT json_array(json_group_array(json_array(" + columns +
                  ")), (SELECT count(*) FROM audit_log)) FROM (SELECT * FROM " + table + " ORDER BY id)")
      .getString();
  }

  inline std::int64_t countRows(SQLite::Database& connection, std::string const& table)
  {
    return connection.execAndGet("SELECT count(*) FROM " + table).getInt64();
  }
} // namespace nest::test
