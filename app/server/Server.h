// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/AccessVerifier.h>

#include <cstdint>
#include <functional>

namespace nest
{
  class RateBook;
}

namespace nest::server
{
  struct ServerOptions;

  // Serves until SIGINT/SIGTERM and returns the process exit code. Only the
  // test build substitutes local sources for Access keys and exchange rates.
  //
  // beforeCreate runs just before the write transaction of a creation. Only the
  // test build passes one, to hold a request back while others overtake it.
  std::int32_t runServer(ServerOptions const& options,
                         AccessKeyFetcher fetchKeys,
                         RateBook& rates,
                         std::function<void()> beforeCreate = {});
} // namespace nest::server
