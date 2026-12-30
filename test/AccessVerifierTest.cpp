// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/AccessVerifier.h>

#include "AccessTestSupport.h"
#include <nest/Error.h>

#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>
#include <jwt-cpp/jwt.h>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <future>
#include <string>
#include <utility>
#include <vector>

using nest::AccessVerifier;
using nest::Error;
using nest::test::accessKey;
using nest::test::FakeKeySource;
using nest::test::kTokenTtl;
using nest::test::signToken;
using nest::test::testKey;
using nest::test::TokenSpec;
using std::chrono::hours;
using std::chrono::minutes;
using std::chrono::seconds;

namespace
{
  constexpr auto kNow = std::chrono::sys_days{std::chrono::year{2027} / 1 / 15} + hours{12};

  TokenSpec validAt(std::chrono::sys_seconds const now)
  {
    return TokenSpec{.optExpiresAt = now + kTokenTtl, .optNotBefore = now - minutes{1}};
  }

  std::string validToken(std::chrono::sys_seconds const now, std::string keyId = "key-1", std::size_t keyIndex = 0)
  {
    auto spec = validAt(now);
    spec.keyId = std::move(keyId);
    return signToken(testKey(keyIndex), spec);
  }

  AccessVerifier makeVerifier(FakeKeySource& source)
  {
    return AccessVerifier{nest::test::kTeamDomain, nest::test::kAudience, source.fetcher()};
  }
} // namespace

TEST_CASE("AccessVerifier - accepts a valid assertion and returns its email")
{
  auto source = FakeKeySource{};
  source.serve({accessKey("key-1", testKey(0))});
  auto verifier = makeVerifier(source);

  auto const res = verifier.verify(validToken(kNow), kNow);
  REQUIRE(res.has_value());
  CHECK(*res == "Member.A@Example.Test");
  CHECK(source.fetches == 1);

  // Cached keys serve later requests without another fetch.
  constexpr auto kCachedTime = kNow + minutes{30};
  CHECK(verifier.verify(validToken(kCachedTime), kCachedTime).has_value());
  CHECK(source.fetches == 1);
}

TEST_CASE("AccessVerifier - every failed check is Unauthenticated")
{
  auto source = FakeKeySource{};
  source.serve({accessKey("key-1", testKey(0))});
  auto verifier = makeVerifier(source);

  auto const tokenWith = [](auto const& change)
  {
    auto spec = validAt(kNow);
    change(spec);
    return signToken(testKey(0), spec);
  };

  constexpr auto kRejectedOffset = seconds{61};
  auto const rejected = std::vector<std::pair<char const*, std::string>>{
    {"empty", ""},
    {"not a JWT", "not-a-token"},
    {"wrong audience", tokenWith([](TokenSpec& spec) { spec.audience = "other-application"; })},
    {"wrong issuer", tokenWith([](TokenSpec& spec) { spec.issuer = "https://other.cloudflareaccess.com"; })},
    {"expired beyond the skew", tokenWith([&](TokenSpec& spec) { spec.optExpiresAt = kNow - kRejectedOffset; })},
    {"not yet valid beyond the skew", tokenWith([&](TokenSpec& spec) { spec.optNotBefore = kNow + kRejectedOffset; })},
    {"no expiry", tokenWith([](TokenSpec& spec) { spec.optExpiresAt.reset(); })},
    {"no email", tokenWith([](TokenSpec& spec) { spec.optEmail.reset(); })},
    {"empty email", tokenWith([](TokenSpec& spec) { spec.optEmail = ""; })},
    {"signed by another key under a known key ID", signToken(testKey(1), validAt(kNow))},
    {
      "HS256 keyed with the public key",
      jwt::create<nest::test::JwtTraits>()
        .set_key_id("key-1")
        .set_issuer(nest::test::kIssuer)
        .set_audience(nest::test::kAudience)
        .set_expires_at(kNow + kTokenTtl)
        .set_payload_claim("email", jwt::basic_claim<nest::test::JwtTraits>{std::string{"member.a@example.test"}})
        .sign(jwt::algorithm::hs256{testKey(0).publicPem}),
    },
    {
      "unsigned",
      jwt::create<nest::test::JwtTraits>()
        .set_key_id("key-1")
        .set_issuer(nest::test::kIssuer)
        .set_audience(nest::test::kAudience)
        .set_expires_at(kNow + kTokenTtl)
        .set_payload_claim("email", jwt::basic_claim<nest::test::JwtTraits>{std::string{"member.a@example.test"}})
        .sign(jwt::algorithm::none{}),
    },
  };

  for (auto const& [label, token] : rejected)
  {
    INFO(label);
    auto const res = verifier.verify(token, kNow);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == Error::Code::Unauthenticated);
  }

  // Within the skew both bounds still pass.
  constexpr auto kAcceptedOffset = seconds{59};
  CHECK(
    verifier.verify(tokenWith([&](TokenSpec& spec) { spec.optExpiresAt = kNow - kAcceptedOffset; }), kNow).has_value());
  CHECK(
    verifier.verify(tokenWith([&](TokenSpec& spec) { spec.optNotBefore = kNow + kAcceptedOffset; }), kNow).has_value());
}

TEST_CASE("AccessVerifier - with no key set every token is Unavailable, and fetches are a minute apart")
{
  auto source = FakeKeySource{};
  source.fail();
  auto verifier = makeVerifier(source);

  auto const firstRes = verifier.verify(validToken(kNow), kNow);
  REQUIRE_FALSE(firstRes.has_value());
  CHECK(firstRes.error().code == Error::Code::Unavailable);
  CHECK(source.fetches == 1);

  constexpr auto kEarlyRetryTime = kNow + seconds{30};
  auto const soonRes = verifier.verify(validToken(kEarlyRetryTime), kEarlyRetryTime);
  REQUIRE_FALSE(soonRes.has_value());
  CHECK(soonRes.error().code == Error::Code::Unavailable);
  CHECK(source.fetches == 1);

  source.serve({accessKey("key-1", testKey(0))});
  constexpr auto kRetryTime = kNow + seconds{61};
  CHECK(verifier.verify(validToken(kRetryTime), kRetryTime).has_value());
  CHECK(source.fetches == 2);
}

TEST_CASE("AccessVerifier - an unknown key ID refreshes the key set, at most once a minute")
{
  auto source = FakeKeySource{};
  source.serve({accessKey("key-1", testKey(0))});
  auto verifier = makeVerifier(source);
  REQUIRE(verifier.verify(validToken(kNow), kNow).has_value());

  // Rotation: a newly published key is picked up on first sight.
  source.serve({accessKey("key-1", testKey(0)), accessKey("key-2", testKey(1))});
  constexpr auto kRotationTime = kNow + minutes{2};
  CHECK(verifier.verify(validToken(kRotationTime, "key-2", 1), kRotationTime).has_value());
  CHECK(source.fetches == 2);

  // A key ID that is still unknown cannot force another fetch right away.
  constexpr auto kUnknownTime = kRotationTime + seconds{10};
  auto const unknownRes = verifier.verify(validToken(kUnknownTime, "key-9"), kUnknownTime);
  REQUIRE_FALSE(unknownRes.has_value());
  CHECK(unknownRes.error().code == Error::Code::Unauthenticated);
  CHECK(source.fetches == 2);
}

TEST_CASE("AccessVerifier - a failed refresh keeps the cached keys until they are a day old")
{
  auto source = FakeKeySource{};
  source.serve({accessKey("key-1", testKey(0))});
  auto verifier = makeVerifier(source);
  REQUIRE(verifier.verify(validToken(kNow), kNow).has_value());

  source.fail();
  auto const staleTime = kNow + hours{2};
  CHECK(verifier.verify(validToken(staleTime), staleTime).has_value());
  CHECK(source.fetches == 2);

  constexpr auto kLastUsableTime = kNow + hours{24};
  CHECK(verifier.verify(validToken(kLastUsableTime), kLastUsableTime).has_value());

  auto const expiredTime = kLastUsableTime + seconds{1};
  auto const res = verifier.verify(validToken(expiredTime), expiredTime);
  REQUIRE_FALSE(res.has_value());
  CHECK(res.error().code == Error::Code::Unavailable);
  CHECK(res.error().message.contains("key endpoint unreachable"));

  source.serve({accessKey("key-1", testKey(0))});
  constexpr auto kRecoveryTime = kNow + hours{25};
  CHECK(verifier.verify(validToken(kRecoveryTime), kRecoveryTime).has_value());
}

TEST_CASE("AccessVerifier - concurrent requests share one refresh")
{
  auto source = FakeKeySource{};
  source.serve({accessKey("key-1", testKey(0))});
  constexpr auto kFetchDelay = std::chrono::milliseconds{100};
  source.delay = kFetchDelay;
  auto verifier = makeVerifier(source);
  auto const token = validToken(kNow);

  auto results = std::vector<std::future<bool>>{};

  for (std::int32_t i = 0; i < 8; ++i)
  {
    results.push_back(
      std::async(std::launch::async, [&verifier, &token] { return verifier.verify(token, kNow).has_value(); }));
  }

  for (auto& result : results)
  {
    CHECK(result.get());
  }

  CHECK(source.fetches == 1);
}

TEST_CASE("isAccessTeamDomain - accepts only TEAM.cloudflareaccess.com")
{
  CHECK(nest::isAccessTeamDomain("household.cloudflareaccess.com"));
  CHECK(nest::isAccessTeamDomain("quiet-meadow-0042.cloudflareaccess.com"));

  for (auto const* text : {
         "",
         ".cloudflareaccess.com",
         "cloudflareaccess.com",
         "Household.cloudflareaccess.com",
         "-team.cloudflareaccess.com",
         "team-.cloudflareaccess.com",
         "a.b.cloudflareaccess.com",
         "team.cloudflareaccess.com.evil.test",
         "127.0.0.1",
         "team.cloudflareaccess.com:8443",
       })
  {
    INFO(text);
    CHECK_FALSE(nest::isAccessTeamDomain(text));
  }
}

TEST_CASE("AccessVerifier - a fetcher that throws is a failed fetch, not an invalid token")
{
  auto source = FakeKeySource{};
  source.throwOnFetch();
  auto verifier = makeVerifier(source);

  auto const firstRes = verifier.verify(validToken(kNow), kNow);
  REQUIRE_FALSE(firstRes.has_value());
  CHECK(firstRes.error().code == Error::Code::Unavailable);
  CHECK(firstRes.error().message.contains("key endpoint threw"));

  source.serve({accessKey("key-1", testKey(0))});
  auto const retryTime = kNow + minutes{2};
  REQUIRE(verifier.verify(validToken(retryTime), retryTime).has_value());

  // A stale cache whose refresh throws keeps serving.
  source.throwOnFetch();
  auto const staleTime = kNow + hours{2};
  CHECK(verifier.verify(validToken(staleTime), staleTime).has_value());
  CHECK(source.fetches == 3);
}

TEST_CASE("AccessVerifier - a key rotated while refreshes fail is Unavailable, then accepted after recovery")
{
  auto source = FakeKeySource{};
  source.serve({accessKey("key-1", testKey(0))});
  auto verifier = makeVerifier(source);
  REQUIRE(verifier.verify(validToken(kNow), kNow).has_value());

  source.fail();
  constexpr auto kRotationTime = kNow + minutes{2};
  auto const rotatedRes = verifier.verify(validToken(kRotationTime, "key-2", 1), kRotationTime);
  REQUIRE_FALSE(rotatedRes.has_value());
  CHECK(rotatedRes.error().code == Error::Code::Unavailable);

  // The cached key still works during the outage.
  constexpr auto kOutageTime = kRotationTime + seconds{10};
  CHECK(verifier.verify(validToken(kOutageTime), kOutageTime).has_value());

  source.serve({accessKey("key-1", testKey(0)), accessKey("key-2", testKey(1))});
  constexpr auto kRecoveryTime = kRotationTime + minutes{2};
  CHECK(verifier.verify(validToken(kRecoveryTime, "key-2", 1), kRecoveryTime).has_value());

  // Once refreshes succeed again, a key that is still unknown is a bad token.
  constexpr auto kUnknownTime = kRecoveryTime + minutes{2};
  auto const unknownRes = verifier.verify(validToken(kUnknownTime, "key-9"), kUnknownTime);
  REQUIRE_FALSE(unknownRes.has_value());
  CHECK(unknownRes.error().code == Error::Code::Unauthenticated);
}
