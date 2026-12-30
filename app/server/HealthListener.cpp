// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "HealthListener.h"

#include <nest/Database.h>
#include <nest/Error.h>

#include <SQLiteCpp/Database.h>
#include <SQLiteCpp/Exception.h>
#include <asm-generic/socket.h>
#include <httplib.h>
#include <sys/socket.h>

#include <cstdint>
#include <cstdio>
#include <format>
#include <memory>
#include <tuple>

namespace nest::server
{
  namespace
  {
    constexpr auto kLoopback = "127.0.0.1";
  } // namespace

  Result<std::unique_ptr<HealthListener>> HealthListener::start(std::uint16_t const port, Database& database)
  {
    auto listenerPtr = std::unique_ptr<HealthListener>{new HealthListener{}};
    auto& listener = *listenerPtr;

    listener._server.Get("/healthz",
                         [&database](httplib::Request const& /*request*/, httplib::Response& response)
                         {
                           auto const healthy = database.exclusive(
                             [](SQLite::Database& connection)
                             {
                               try
                               {
                                 std::ignore = connection.execAndGet("SELECT count(*) FROM ledger").getInt();
                                 return true;
                               }
                               catch (SQLite::Exception const&)
                               {
                                 return false;
                               }
                             });

                           response.status =
                             healthy ? httplib::StatusCode::OK_200 : httplib::StatusCode::ServiceUnavailable_503;
                           response.set_content(healthy ? "ok\n" : "database unavailable\n", "text/plain");
                         });

    // httplib defaults to SO_REUSEPORT on Linux, which lets two instances answer
    // each other's health checks. SO_REUSEADDR permits a restart but not sharing.
    listener._server.set_socket_options(
      [](std::int32_t const fd)
      {
        constexpr std::int32_t kEnabled = 1;
        std::ignore = ::setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &kEnabled, sizeof(kEnabled));
      });

    if (!listener._server.bind_to_port(kLoopback, port))
    {
      return makeError(Error::Code::Unavailable, std::format("cannot bind health listener to {}:{}", kLoopback, port));
    }

    listener._thread = std::jthread{[&listener]
                                    {
                                      if (!listener._server.listen_after_bind())
                                      {
                                        std::fputs("nest-server: health listener stopped unexpectedly\n", stderr);
                                      }
                                    }};

    // httplib's stop() is a no-op until the accept loop runs, so the
    // destructor must never race ahead of it: wait for either outcome.
    listener._server.wait_until_ready();

    if (!listener._server.is_running())
    {
      return makeError(
        Error::Code::Unavailable, std::format("health listener on {}:{} stopped during startup", kLoopback, port));
    }

    return listenerPtr;
  }

  HealthListener::~HealthListener()
  {
    _server.stop();
  }
} // namespace nest::server
