// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <SQLiteCpp/Exception.h>

#include <string_view>

namespace nest::detail
{
  // Translates a SQLiteCpp exception into a Nest error. Lock contention
  // (SQLITE_BUSY, SQLITE_LOCKED) becomes Error::Code::Busy so callers can
  // retry; everything else is Error::Code::Storage.
  Error sqliteError(SQLite::Exception const& exception, std::string_view context);
} // namespace nest::detail
