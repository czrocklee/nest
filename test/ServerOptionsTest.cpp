// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "../app/server/ServerOptions.h"

#include "TestSupport.h"
#include <nest/Error.h>

#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>

#include <algorithm>
#include <array>
#include <cstddef>
#include <iterator>
#include <string>
#include <string_view>
#include <vector>

using nest::test::codeOf;

namespace
{
  constexpr auto kComplete = std::to_array<char const*>({
    "--db",
    "nest.sqlite",
    "--web-root",
    "/web",
    "--access-team-domain",
    "household.cloudflareaccess.com",
    "--access-audience",
    "aud-tag",
    "--members",
    "members.json",
    "--public-origin",
    "https://nest.example.test",
  });

  // A complete command line with these options after it. One that is already there gets the new value.
  nest::Result<nest::server::ServerOptions> parseWith(std::vector<char const*> const& changes)
  {
    auto argv = std::vector{"nest-server"};
    argv.insert(argv.end(), kComplete.begin(), kComplete.end());

    for (std::size_t i = 0; i < changes.size(); i += 2)
    {
      auto const known = std::ranges::find(argv, std::string_view{changes[i]});

      if (known == argv.end())
      {
        argv.insert(argv.end(), {changes[i], changes[i + 1]});
      }
      else
      {
        *std::next(known) = changes[i + 1];
      }
    }

    return nest::server::parseServerOptions(argv);
  }
} // namespace

TEST_CASE("parseServerOptions - accepts the module's command line")
{
  auto const res = parseWith({"--port", "8471", "--health-port", "9471", "--time-zone", "Europe/London"});
  REQUIRE(res.has_value());
  CHECK(res->databasePath == "nest.sqlite");
  CHECK(res->webRoot == "/web");
  CHECK(res->port == 8471);
  CHECK(res->healthPort == 9471);
  CHECK(res->timeZone == "Europe/London");
  CHECK(res->accessTeamDomain == "household.cloudflareaccess.com");
  CHECK(res->accessAudience == "aud-tag");
  CHECK(res->membersPath == "members.json");
  CHECK(res->publicOrigin == "https://nest.example.test");
}

TEST_CASE("parseServerOptions - rejects repeated, empty, unknown and valueless options, and invalid ports")
{
  for (auto const& arguments : std::vector<std::vector<char const*>>{
         {"--port", "1", "--port", "2"},
         {"--time-zone", ""},
         {"--bind", "0.0.0.0"},
         {"--port", "0"},
         {"--port", "70000"},
         {"--port", "9000", "--health-port", "9000"},
         {"--time-zone", "--port"},
         {"--time-zone"},
         {"serve"},
       })
  {
    auto argv = std::vector{"nest-server"};
    argv.insert(argv.end(), kComplete.begin(), kComplete.end());
    REQUIRE(nest::server::parseServerOptions(argv).has_value());
    argv.insert(argv.end(), arguments.begin(), arguments.end());
    CAPTURE(arguments);
    CHECK(codeOf(nest::server::parseServerOptions(argv)) == nest::Error::Code::InvalidInput);
  }
}

TEST_CASE("parseServerOptions - the team domain is one of Cloudflare Access")
{
  for (auto const* domain : {"127.0.0.1", "cloudflareaccess.com", "a.b.cloudflareaccess.com", "https://a.test"})
  {
    INFO(domain);
    auto const res = parseWith({"--access-team-domain", domain});
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().message.contains("--access-team-domain must"));
  }
}

TEST_CASE("parseServerOptions - the public origin is what a browser sends in Origin")
{
  auto const label = std::string(63, 'a');
  auto const longest = "https://" + label + "." + label + "." + label + "." + label.substr(2);
  auto const longHost = longest + "a";
  auto const longLabel = "https://" + label + "a.test";

  for (auto const* origin : {
         "http://nest.example.test",
         "https://",
         "https://nest.example.test/",
         "https://Nest.test",
         "https://nest.example.test:443",
         "https://nest.example.test:08443",
         "https://nest.example.test:",
         "https://a:1:2",
         "https://a..b",
         "https://:8443",
         "https://-nest.test",
         "https://nest-.test",
         "https://127.1",
         "https://2130706433",
         "https://127.00.0.1",
         "https://256.0.0.1",
         "https://1.2.3.4.5",
         "https://nest.1:8443",
         "https://nest.0x",
         "https://nest.0xff",
         longLabel.c_str(),
         longHost.c_str(),
       })
  {
    INFO(origin);
    auto const res = parseWith({"--public-origin", origin});
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().message.contains("--public-origin must"));
  }

  for (auto const* origin : {
         "https://nest.example.test",
         "https://nest.example.test:8443",
         "https://localhost:1",
         "https://123.nest-2.test",
         "https://127.0.0.1:65535",
         "https://0.1.10.255",
         longest.c_str(),
       })
  {
    INFO(origin);
    auto const res = parseWith({"--public-origin", origin});
    REQUIRE(res.has_value());
    CHECK(res->publicOrigin == origin);
  }
}

TEST_CASE("parseServerOptions - every other option is required: there is no unauthenticated mode")
{
  for (std::size_t omitted = 0; omitted < kComplete.size(); omitted += 2)
  {
    auto argv = std::vector{"nest-server"};
    argv.insert(argv.end(), kComplete.begin(), kComplete.end());
    auto const flag = argv.begin() + 1 + static_cast<std::ptrdiff_t>(omitted);
    argv.erase(flag, flag + 2);
    INFO(kComplete.at(omitted));
    CHECK(codeOf(nest::server::parseServerOptions(argv)) == nest::Error::Code::InvalidInput);
  }
}
