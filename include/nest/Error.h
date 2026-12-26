// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <cstdint>
#include <expected>
#include <string>
#include <string_view>
#include <utility>

namespace nest
{
  struct Error final
  {
    enum class Code : std::uint8_t
    {
      BudgetRevisionConflict,
      CategoryNameTaken,
      InvalidInput,
      Unauthenticated,
      Forbidden,
      Conflict,
      LedgerInitialized,
      LedgerNotInitialized,
      LedgerNotStarted,
      LedgerRestored,
      MemberMismatch,
      NotFound,
      OriginMismatch,
      PreviewStale,
      RequestAbandoned,
      BillNotDue,
      RequestIdConflict,
      Storage,
      Busy,
      Unavailable,
      VersionConflict,
      Internal,
    };

    Code code = Code::Internal;
    std::string message{};
  };

  template<typename T = void>
  using Result = std::expected<T, Error>;

  inline std::unexpected<Error> makeError(Error::Code const code, std::string message)
  {
    return std::unexpected(Error{.code = code, .message = std::move(message)});
  }

  std::string_view errorCodeName(Error::Code code) noexcept;
} // namespace nest
