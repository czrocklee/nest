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
#include <print>
#include <span>
#include <sstream>
#include <string_view>

int main(int argc, char** argv)
{
  constexpr std::int32_t kSignArgumentCount = 5;
  auto const args = std::span{argv, static_cast<std::size_t>(argc)};
  auto const usage = []
  {
    std::fputs("usage: nest-test-access keygen DIR | sign DIR EMAIL AUDIENCE\n", stderr);
    return 2;
  };

  if (argc < 3)
  {
    return usage();
  }

  auto const command = std::string_view{args[1]};
  auto directory = std::filesystem::path{};
  directory.assign(std::filesystem::path::string_type{args[2]});

  if (command == "keygen" && argc == 3)
  {
    auto const write = [](std::filesystem::path const& path, std::string_view const content)
    {
      auto file = std::ofstream{path};
      file << content;
      file.close();

      if (!file)
      {
        std::println(stderr, "cannot write {}", path.native());
        return false;
      }

      return true;
    };
    auto const key = nest::test::generateTestKey();
    using Json = nest::test::JwtTraits::value_type;
    auto const jwk = nest::test::jwk("key-1", key);
    auto const set = Json{{"keys", Json::array({jwk})}}.dump();
    return write(directory / "key.pem", key.privatePem) && write(directory / "jwks.json", set) ? 0 : 1;
  }

  if (command == "sign" && argc == kSignArgumentCount)
  {
    auto buffer = std::ostringstream{};
    buffer << std::ifstream{directory / "key.pem"}.rdbuf();

    auto spec = nest::test::validSpec(std::chrono::floor<std::chrono::seconds>(std::chrono::system_clock::now()));
    spec.audience = args[4];
    spec.optEmail = args[3];
    std::puts(nest::test::signToken(nest::test::TestKey{.privatePem = buffer.str()}, spec).c_str());
    return 0;
  }

  return usage();
}
