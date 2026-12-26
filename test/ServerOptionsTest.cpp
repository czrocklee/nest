// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "../app/server/ServerOptions.h"

#include <catch2/catch_test_macros.hpp>

#include <initializer_list>
#include <vector>

namespace
{
  nest::Result<nest::server::ServerOptions> parse(std::initializer_list<char const*> const arguments)
  {
    auto argv = std::vector<char const*>{"nest-server"};
    argv.insert(argv.end(), arguments);
    return nest::server::parseServerOptions(argv);
  }
} // namespace

TEST_CASE("parseServerOptions - accepts the module's command line")
{
  auto const res = parse({"--db",
                          "/var/lib/nest/test/nest.sqlite",
                          "--web-root",
                          "/web",
                          "--port",
                          "8471",
                          "--health-port",
                          "9471",
                          "--time-zone",
                          "Asia/Tokyo",
                          "--access-team-domain",
                          "household.cloudflareaccess.com",
                          "--access-audience",
                          "aud-tag",
                          "--members",
                          "/etc/nest/members.json",
                          "--public-origin",
                          "https://nest.example.test"});
  REQUIRE(res.has_value());
  CHECK(res->port == 8471);
  CHECK(res->healthPort == 9471);
  CHECK(res->accessTeamDomain == "household.cloudflareaccess.com");
  CHECK(res->accessAudience == "aud-tag");
  CHECK(res->membersPath == "/etc/nest/members.json");
  CHECK(res->publicOrigin == "https://nest.example.test");
}

TEST_CASE("parseServerOptions - rejects repeated, empty, unknown, missing, and invalid options")
{
  auto const access = std::vector<char const*>{"--access-team-domain",
                                               "household.cloudflareaccess.com",
                                               "--access-audience",
                                               "aud",
                                               "--members",
                                               "m.json",
                                               "--public-origin",
                                               "https://nest.example.test"};

  for (auto const& arguments : std::vector<std::vector<char const*>>{
         {"--db", "a", "--web-root", "w", "--port", "1", "--port", "2"},
         {"--db", "", "--web-root", "w"},
         {"--db", "a", "--web-root", "w", "--bind", "0.0.0.0"},
         {"--db", "a", "--web-root", "w", "--port", "0"},
         {"--db", "a", "--web-root", "w", "--port", "70000"},
         {"--db", "a", "--web-root", "w", "--port", "9000", "--health-port", "9000"},
         {"--web-root", "w"},
         {"--db", "a", "--web-root", "w", "--time-zone", "--port"},
       })
  {
    auto argv = std::vector<char const*>{"nest-server"};
    argv.insert(argv.end(), arguments.begin(), arguments.end());
    argv.insert(argv.end(), access.begin(), access.end());
    auto const res = nest::server::parseServerOptions(argv);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == nest::Error::Code::InvalidInput);
  }

  auto const domainRes = parse({"--access-team-domain", "127.0.0.1"});
  REQUIRE_FALSE(domainRes.has_value());
  CHECK(domainRes.error().message.find("--access-team-domain must") != std::string::npos);

  for (auto const* origin : {"http://nest.example.test",
                             "https://",
                             "https://nest.example.test/",
                             "https://Nest.test",
                             "https://nest.example.test:443",
                             "https://nest.example.test:08443",
                             "https://nest.example.test:",
                             "https://a:1:2",
                             "https://a..b",
                             "https://:8443"})
  {
    INFO(origin);
    auto const res = parse({"--db", "a", "--web-root", "w", "--public-origin", origin});
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().message.find("--public-origin must") != std::string::npos);
  }

  // A valid origin gets past its own check to the missing options.
  for (auto const* origin : {"https://nest.example.test", "https://nest.example.test:8443", "https://localhost:1"})
  {
    INFO(origin);
    auto const res = parse({"--db", "a", "--web-root", "w", "--public-origin", origin});
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().message.find("are required") != std::string::npos);
  }

  // Each of these options is required: there is no unauthenticated mode.
  for (std::size_t omitted = 0; omitted < access.size(); omitted += 2)
  {
    auto argv = std::vector<char const*>{"nest-server", "--db", "a", "--web-root", "w"};

    for (std::size_t i = 0; i < access.size(); i += 2)
    {
      if (i != omitted)
      {
        argv.insert(argv.end(), {access[i], access[i + 1]});
      }
    }

    INFO(access[omitted]);
    auto const res = nest::server::parseServerOptions(argv);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == nest::Error::Code::InvalidInput);
  }
}
