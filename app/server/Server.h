// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include "ServerOptions.h"
#include <nest/AccessVerifier.h>
#include <nest/ExchangeRate.h>

#include <functional>

namespace nest::server
{
  // Serves until SIGINT/SIGTERM and returns the process exit code. Only the
  // test build substitutes local sources for Access keys and exchange rates.
  //
  // beforeCreate runs just before a creation reaches the database. Only the
  // test build passes one, to hold a request back while others overtake it.
  int runServer(ServerOptions const& options,
                AccessKeyFetcher fetchKeys,
                RateBook& rates,
                std::function<void()> beforeCreate = {});
} // namespace nest::server
