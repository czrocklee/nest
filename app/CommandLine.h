// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <map>
#include <span>
#include <string_view>

namespace nest
{
  // The values of the options after the program name, given as "--flag VALUE" in
  // any order. Refuses unknown, repeated and valueless options, a required one
  // that is missing, and any argument but the one command, if there is one.
  Result<std::map<std::string_view, std::string_view>> parseCommandLine(
    std::span<char const* const> arguments,
    std::string_view command,
    std::span<std::string_view const> requiredFlags,
    std::span<std::string_view const> optionalFlags);
} // namespace nest
