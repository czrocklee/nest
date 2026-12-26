// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <string>
#include <string_view>

namespace nest
{
  // Random (version 4) UUID in canonical lowercase form.
  std::string generateUuid();

  // Canonical lowercase form of any version.
  bool isCanonicalUuid(std::string_view text) noexcept;
} // namespace nest
