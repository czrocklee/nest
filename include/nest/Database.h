// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <SQLiteCpp/Database.h>

#include <filesystem>
#include <memory>
#include <mutex>
#include <utility>

namespace nest
{
  // The process owns exactly one SQLite connection. Every request runs its
  // whole transaction inside exclusive(), so database work is serialized while
  // the HTTP layer stays multithreaded.
  class Database final
  {
  public:
    // Opens or creates the file. Identifies it read-only first and rejects
    // anything that is neither empty nor a current Nest database. Enable WAL
    // only after verifying or creating the schema.
    static Result<std::unique_ptr<Database>> open(std::filesystem::path const& path);

    Database(Database const&) = delete;
    Database& operator=(Database const&) = delete;
    Database(Database&&) = delete;
    Database& operator=(Database&&) = delete;
    ~Database() = default;

    template<typename Function>
    decltype(auto) exclusive(Function&& function)
    {
      auto const lock = std::scoped_lock{_mutex};
      return std::forward<Function>(function)(_connection);
    }

  private:
    explicit Database(std::filesystem::path const& path);

    std::mutex _mutex;
    SQLite::Database _connection;
  };
} // namespace nest

namespace nest::detail
{
  Result<> bootstrap(SQLite::Database& connection);
} // namespace nest::detail
