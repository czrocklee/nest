// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <chrono>
#include <string>

namespace nest::detail
{
  // The body of an HTTP 200 answer over a verified connection; Unavailable
  // otherwise. The timeout covers connecting and the whole answer separately.
  Result<std::string> httpsGet(std::string const& host, std::string const& path, std::chrono::seconds timeout);
} // namespace nest::detail
