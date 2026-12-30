// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "SqliteError.h"

#include <nest/Error.h>

#include <SQLiteCpp/Exception.h>
#include <sqlite3.h>

#include <format>
#include <string_view>

namespace nest::detail
{
  Error sqliteError(SQLite::Exception const& exception, std::string_view const context)
  {
    auto const primary = exception.getErrorCode() & 0xFF;
    auto const code = primary == SQLITE_BUSY || primary == SQLITE_LOCKED ? Error::Code::Busy : Error::Code::Storage;
    return Error{.code = code, .message = std::format("{}: {}", context, exception.what())};
  }
} // namespace nest::detail
