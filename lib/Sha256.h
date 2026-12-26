// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <string>
#include <string_view>

namespace nest::detail
{
  // Lowercase hexadecimal SHA-256 digest.
  Result<std::string> sha256Hex(std::string_view text);
} // namespace nest::detail
