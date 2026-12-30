// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/detail/Text.h>

#include <ranges>
#include <string>
#include <string_view>

namespace nest::detail
{
  std::string lowercaseAscii(std::string_view const text)
  {
    return text |
           std::views::transform([](char const ch)
                                 { return ch >= 'A' && ch <= 'Z' ? static_cast<char>(ch - 'A' + 'a') : ch; }) |
           std::ranges::to<std::string>();
  }
} // namespace nest::detail
