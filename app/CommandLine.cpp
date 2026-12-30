// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "CommandLine.h"

#include <nest/Error.h>

#include <algorithm>
#include <cstddef>
#include <format>
#include <map>
#include <span>
#include <string_view>

namespace nest
{
  Result<std::map<std::string_view, std::string_view>> parseCommandLine(
    std::span<char const* const> const arguments,
    std::string_view const command,
    std::span<std::string_view const> const requiredFlags,
    std::span<std::string_view const> const optionalFlags)
  {
    auto values = std::map<std::string_view, std::string_view>{};
    bool hasCommand = command.empty();

    for (std::size_t i = 1; i < arguments.size(); ++i)
    {
      auto const token = std::string_view{arguments[i]};

      if (!token.starts_with("--"))
      {
        if (hasCommand || token != command)
        {
          return makeError(Error::Code::InvalidInput, std::format("unexpected argument '{}'", token));
        }

        hasCommand = true;
        continue;
      }

      if (!std::ranges::contains(requiredFlags, token) && !std::ranges::contains(optionalFlags, token))
      {
        return makeError(Error::Code::InvalidInput, std::format("unknown option {}", token));
      }

      if (values.contains(token))
      {
        return makeError(Error::Code::InvalidInput, std::format("option {} given more than once", token));
      }

      // "--actor --budget 1" means --actor is missing its value; never take
      // the next option as the value.
      auto const value = i + 1 < arguments.size() ? std::string_view{arguments[++i]} : std::string_view{};

      if (value.empty() || value.starts_with("--"))
      {
        return makeError(Error::Code::InvalidInput, std::format("{} requires a value", token));
      }

      values.emplace(token, value);
    }

    if (!hasCommand)
    {
      return makeError(Error::Code::InvalidInput, std::format("the command '{}' is required", command));
    }

    for (auto const flag : requiredFlags)
    {
      if (!values.contains(flag))
      {
        return makeError(Error::Code::InvalidInput, std::format("{} is required", flag));
      }
    }

    return values;
  }
} // namespace nest
