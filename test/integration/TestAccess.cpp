// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

// Test helper standing in for Cloudflare Access. Built only with the tests.
//
//   nest-test-access keygen DIR                 writes DIR/key.pem and DIR/jwks.json (kid "key-1")
//   nest-test-access sign DIR EMAIL AUDIENCE    prints an assertion valid for ten minutes

#include "../AccessTestSupport.h"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <span>
#include <sstream>
#include <string_view>

int main(int argc, char** argv)
{
  constexpr std::int32_t kSignArgumentCount = 5;
  auto const args = std::span{argv, static_cast<std::size_t>(argc)};
  auto const command = argc > 2 ? std::string_view{args[1]} : std::string_view{};
  auto directory = std::filesystem::path{};

  if (argc > 2)
  {
    directory.assign(std::filesystem::path::string_type{args[2]});
  }

  if (command == "keygen" && argc == 3)
  {
    auto const key = nest::test::generateTestKey();
    std::ofstream{directory / "key.pem"} << key.privatePem;
    using Json = nest::test::JwtTraits::value_type;
    auto const jwk = nest::test::jwk("key-1", key);
    std::ofstream{directory / "jwks.json"} << Json{{"keys", Json::array({jwk})}}.dump();
    return 0;
  }

  if (command == "sign" && argc == kSignArgumentCount)
  {
    auto buffer = std::ostringstream{};
    buffer << std::ifstream{directory / "key.pem"}.rdbuf();

    auto const now = std::chrono::floor<std::chrono::seconds>(std::chrono::system_clock::now());
    auto spec = nest::test::TokenSpec{
      .audience = args[4],
      .optExpiresAt = now + nest::test::kTokenTtl,
      .optNotBefore = now - std::chrono::minutes{1},
    };
    spec.optEmail = args[3];
    std::puts(nest::test::signToken(nest::test::TestKey{.privatePem = buffer.str()}, spec).c_str());
    return 0;
  }

  std::fputs("usage: nest-test-access keygen DIR | sign DIR EMAIL AUDIENCE\n", stderr);
  return 2;
}
