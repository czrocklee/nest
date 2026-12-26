// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

// Test helper standing in for Cloudflare Access. Built only with the tests.
//
//   nest-test-access keygen DIR                 writes DIR/key.pem and DIR/jwks.json (kid "key-1")
//   nest-test-access sign DIR EMAIL AUDIENCE    prints an assertion valid for ten minutes

#include "../AccessTestSupport.h"

#include <nlohmann/json.hpp>

#include <chrono>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string_view>

int main(int argc, char** argv)
{
  using namespace std::chrono_literals;

  auto const command = argc > 2 ? std::string_view{argv[1]} : std::string_view{};
  auto const directory = argc > 2 ? std::filesystem::path{argv[2]} : std::filesystem::path{};

  if (command == "keygen" && argc == 3)
  {
    auto const key = nest::test::generateTestKey();
    std::ofstream{directory / "key.pem"} << key.privatePem;
    std::ofstream{directory / "jwks.json"} << nlohmann::json{
      {"keys",
       {{{"kid", "key-1"},
         {"kty", "RSA"},
         {"alg", "RS256"},
         {"use", "sig"},
         {"e", key.exponent},
         {"n", key.modulus}}}}}.dump();
    return 0;
  }

  if (command == "sign" && argc == 5)
  {
    auto buffer = std::ostringstream{};
    buffer << std::ifstream{directory / "key.pem"}.rdbuf();

    auto const now = std::chrono::floor<std::chrono::seconds>(std::chrono::system_clock::now());
    auto spec = nest::test::TokenSpec{.audience = argv[4], .optExpiresAt = now + 10min, .optNotBefore = now - 1min};
    spec.optEmail = argv[3];
    std::printf("%s\n", nest::test::signToken(nest::test::TestKey{.privatePem = buffer.str()}, spec).c_str());
    return 0;
  }

  std::fprintf(stderr, "usage: nest-test-access keygen DIR | sign DIR EMAIL AUDIENCE\n");
  return 2;
}
