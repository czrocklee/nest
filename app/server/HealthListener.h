// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <httplib.h>

#include <cstdint>
#include <memory>
#include <thread>

namespace nest
{
  class Database;
}

namespace nest::server
{
  // Unauthenticated GET /healthz on its own loopback port. The tunnel ingress
  // never points at this port, so it is unreachable from outside the host.
  // /healthz reports that the process serves requests and can query the
  // ledger table; startup readiness (schema, web root) is checked before the
  // listener starts, and a failed check exits the process instead.
  class HealthListener final
  {
  public:
    // Returns only after the listener thread is accepting connections or has
    // exited; in the latter case the result is an error.
    static Result<std::unique_ptr<HealthListener>> start(std::uint16_t port, Database& database);

    HealthListener(HealthListener const&) = delete;
    HealthListener& operator=(HealthListener const&) = delete;
    HealthListener(HealthListener&&) = delete;
    HealthListener& operator=(HealthListener&&) = delete;
    ~HealthListener();

  private:
    HealthListener() = default;

    httplib::Server _server;
    std::jthread _thread;
  };
} // namespace nest::server
