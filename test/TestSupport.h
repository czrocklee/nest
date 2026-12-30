// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <SQLiteCpp/Database.h>
#include <catch2/catch_test_macros.hpp>

#include <cstdint>
#include <filesystem>
#include <memory>
#include <optional>
#include <string>
#include <utility>

namespace nest
{
  class Database;
}

namespace nest::test
{
  template<typename T>
  Error::Code codeOf(Result<T> const& res)
  {
    REQUIRE_FALSE(res.has_value());
    return res.error().code;
  }

  template<typename T>
  T requireValue(std::optional<T> optValue, char const* const message)
  {
    if (!optValue)
    {
      FAIL(message);
    }

    return std::move(*optValue);
  }

  class TempDirectory final
  {
  public:
    TempDirectory();
    TempDirectory(TempDirectory const&) = delete;
    TempDirectory& operator=(TempDirectory const&) = delete;
    TempDirectory(TempDirectory&&) = delete;
    TempDirectory& operator=(TempDirectory&&) = delete;
    ~TempDirectory();

    std::filesystem::path const& path() const noexcept { return _path; }

  private:
    std::filesystem::path _path;
  };

  // A migrated database on a throwaway file.
  class TestDatabase final
  {
  public:
    TestDatabase();
    TestDatabase(TestDatabase const&) = delete;
    TestDatabase& operator=(TestDatabase const&) = delete;
    TestDatabase(TestDatabase&&) = delete;
    TestDatabase& operator=(TestDatabase&&) = delete;
    ~TestDatabase();

    // Tests using this are single-threaded, so the lock need not be held.
    SQLite::Database& connection();

  private:
    TempDirectory _directory{};
    std::unique_ptr<Database> _databasePtr;
  };

  void failAuditInserts(SQLite::Database& connection);
  std::string rowsAndAuditCount(SQLite::Database& connection, std::string const& table, std::string const& columns);
  std::int64_t countRows(SQLite::Database& connection, std::string const& table);
} // namespace nest::test
