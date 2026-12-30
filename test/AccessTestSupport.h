// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/AccessVerifier.h>
#include <nest/JwksClient.h>

#include <jwt-cpp/traits/nlohmann-json/traits.h>

#include <atomic>
#include <chrono>
#include <cstddef>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

namespace nest::test
{
  using JwtTraits = jwt::traits::nlohmann_json;

  inline constexpr auto kTeamDomain = "household.cloudflareaccess.com";
  inline constexpr auto kIssuer = "https://household.cloudflareaccess.com";
  inline constexpr auto kAudience = "test-audience-tag";
  inline constexpr auto kTokenTtl = std::chrono::minutes{10};
  inline constexpr auto kNow = std::chrono::sys_days{std::chrono::year{2027} / 1 / 15} + std::chrono::hours{12};

  // An RSA key pair generated for the test run, with its public half in both
  // PEM and JWK (base64url n/e) form.
  struct TestKey final
  {
    std::string privatePem{};
    std::string publicPem{};
    std::string modulus{};
    std::string exponent{};
  };

  TestKey generateTestKey();

  // Generated once per process: RSA generation is slow.
  TestKey const& testKey(std::size_t index);

  struct TokenSpec final
  {
    std::string keyId = "key-1";
    std::string issuer = kIssuer;
    std::string audience = kAudience;
    std::optional<std::chrono::sys_seconds> optExpiresAt{};
    std::optional<std::chrono::sys_seconds> optNotBefore{};
    std::optional<std::string> optEmail = std::string{"Member.A@Example.Test"};
  };

  // What Cloudflare puts into a token for a member who is signed in at this time.
  TokenSpec validSpec(std::chrono::sys_seconds now);

  // Signs like Cloudflare Access: RS256, kid header, audience as an array.
  std::string signToken(TestKey const& key, TokenSpec const& spec);
  JwtTraits::value_type jwk(std::string const& keyId, TestKey const& key);
  AccessKey accessKey(std::string keyId, TestKey const& key);

  // A key endpoint the test controls: serves `keys`, or fails, and counts
  // every fetch.
  struct FakeKeySource final
  {
    std::mutex mutex{};
    std::vector<AccessKey> keys{};
    bool fails = false;
    bool throws = false;
    std::chrono::milliseconds delay{0};
    std::atomic<int> fetches = 0;

    void serve(std::vector<AccessKey> newKeys);
    void fail();
    void throwOnFetch();
    AccessKeyFetcher fetcher();
  };
} // namespace nest::test
