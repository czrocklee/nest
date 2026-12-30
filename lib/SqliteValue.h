// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <SQLiteCpp/Column.h>
#include <SQLiteCpp/Statement.h>

#include <cstdint>
#include <optional>
#include <string>

namespace nest::detail
{
  inline std::optional<std::string> optionalText(SQLite::Column const& column)
  {
    return column.isNull() ? std::nullopt : std::optional{column.getString()};
  }

  inline std::optional<std::int64_t> optionalInteger(SQLite::Column const& column)
  {
    return column.isNull() ? std::nullopt : std::optional<std::int64_t>{column.getInt64()};
  }

  template<typename T>
  void bindOptional(SQLite::Statement& statement, std::int32_t const index, std::optional<T> const& value)
  {
    if (value)
    {
      statement.bind(index, *value);
    }
    else
    {
      statement.bind(index);
    }
  }
} // namespace nest::detail
