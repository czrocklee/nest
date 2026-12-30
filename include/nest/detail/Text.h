// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <charconv>
#include <concepts>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>

namespace nest::detail
{
  // The whole text as a decimal number of this type. An unsigned type accepts no sign.
  template<std::integral T>
  std::optional<T> parseNumber(std::string_view const text)
  {
    auto value = T{};
    auto const [end, ec] = std::from_chars(text.data(), text.data() + text.size(), value);
    return ec == std::errc{} && end == text.data() + text.size() ? std::optional{value} : std::nullopt;
  }

  // Emails and media types compare without case, in ASCII only.
  std::string lowercaseAscii(std::string_view text);
} // namespace nest::detail
