// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/AccessVerifier.h>

#include "AccessTestSupport.h"

#include <catch2/catch_test_macros.hpp>

#include <chrono>
#include <future>
#include <vector>

using namespace std::chrono_literals;
using nest::AccessVerifier;
using nest::Error;
using nest::test::accessKey;
using nest::test::FakeKeySource;
using nest::test::signToken;
using nest::test::testKey;
using nest::test::TokenSpec;

namespace
{
  auto const kNow = std::chrono::sys_days{std::chrono::year{2027} / 1 / 15} + 12h;

  TokenSpec validAt(std::chrono::sys_seconds const now)
  {
    return TokenSpec{.optExpiresAt = now + 10min, .optNotBefore = now - 1min};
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
  CHECK(verifier.verify(validToken(kNow + 30min), kNow + 30min).has_value());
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

  auto const rejected = std::vector<std::pair<char const*, std::string>>{
    {"empty", ""},
    {"not a JWT", "not-a-token"},
    {"wrong audience", tokenWith([](TokenSpec& s) { s.audience = "other-application"; })},
    {"wrong issuer", tokenWith([](TokenSpec& s) { s.issuer = "https://other.cloudflareaccess.com"; })},
    {"expired beyond the skew", tokenWith([](TokenSpec& s) { s.optExpiresAt = kNow - 61s; })},
    {"not yet valid beyond the skew", tokenWith([](TokenSpec& s) { s.optNotBefore = kNow + 61s; })},
    {"no expiry", tokenWith([](TokenSpec& s) { s.optExpiresAt.reset(); })},
    {"no email", tokenWith([](TokenSpec& s) { s.optEmail.reset(); })},
    {"empty email", tokenWith([](TokenSpec& s) { s.optEmail = ""; })},
    {"signed by another key under a known key ID", signToken(testKey(1), validAt(kNow))},
    {"HS256 keyed with the public key",
     jwt::create<nest::test::JwtTraits>()
       .set_key_id("key-1")
       .set_issuer(nest::test::kIssuer)
       .set_audience(nest::test::kAudience)
       .set_expires_at(kNow + 10min)
       .set_payload_claim("email", jwt::basic_claim<nest::test::JwtTraits>{std::string{"member.a@example.test"}})
       .sign(jwt::algorithm::hs256{testKey(0).publicPem})},
    {"unsigned",
     jwt::create<nest::test::JwtTraits>()
       .set_key_id("key-1")
       .set_issuer(nest::test::kIssuer)
       .set_audience(nest::test::kAudience)
       .set_expires_at(kNow + 10min)
       .set_payload_claim("email", jwt::basic_claim<nest::test::JwtTraits>{std::string{"member.a@example.test"}})
       .sign(jwt::algorithm::none{})},
  };

  for (auto const& [label, token] : rejected)
  {
    INFO(label);
    auto const res = verifier.verify(token, kNow);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == Error::Code::Unauthenticated);
  }

  // Within the skew both bounds still pass.
  CHECK(verifier.verify(tokenWith([](TokenSpec& s) { s.optExpiresAt = kNow - 59s; }), kNow).has_value());
  CHECK(verifier.verify(tokenWith([](TokenSpec& s) { s.optNotBefore = kNow + 59s; }), kNow).has_value());
}

TEST_CASE("AccessVerifier - with no key set every token is Unavailable, and fetches are a minute apart")
{
  auto source = FakeKeySource{};
  source.fail();
  auto verifier = makeVerifier(source);

  auto const first = verifier.verify(validToken(kNow), kNow);
  REQUIRE_FALSE(first.has_value());
  CHECK(first.error().code == Error::Code::Unavailable);
  CHECK(source.fetches == 1);

  auto const soon = verifier.verify(validToken(kNow + 30s), kNow + 30s);
  REQUIRE_FALSE(soon.has_value());
  CHECK(soon.error().code == Error::Code::Unavailable);
  CHECK(source.fetches == 1);

  source.serve({accessKey("key-1", testKey(0))});
  CHECK(verifier.verify(validToken(kNow + 61s), kNow + 61s).has_value());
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
  auto const t1 = kNow + 2min;
  CHECK(verifier.verify(validToken(t1, "key-2", 1), t1).has_value());
  CHECK(source.fetches == 2);

  // A key ID that is still unknown cannot force another fetch right away.
  auto const unknown = verifier.verify(validToken(t1 + 10s, "key-9"), t1 + 10s);
  REQUIRE_FALSE(unknown.has_value());
  CHECK(unknown.error().code == Error::Code::Unauthenticated);
  CHECK(source.fetches == 2);
}

TEST_CASE("AccessVerifier - a failed refresh keeps the cached keys until they are a day old")
{
  auto source = FakeKeySource{};
  source.serve({accessKey("key-1", testKey(0))});
  auto verifier = makeVerifier(source);
  REQUIRE(verifier.verify(validToken(kNow), kNow).has_value());

  source.fail();
  auto const stale = kNow + 2h;
  CHECK(verifier.verify(validToken(stale), stale).has_value());
  CHECK(source.fetches == 2);

  auto const lastUsable = kNow + 24h;
  CHECK(verifier.verify(validToken(lastUsable), lastUsable).has_value());

  auto const expired = kNow + 24h + 1s;
  auto const res = verifier.verify(validToken(expired), expired);
  REQUIRE_FALSE(res.has_value());
  CHECK(res.error().code == Error::Code::Unavailable);
  CHECK(res.error().message.find("key endpoint unreachable") != std::string::npos);

  source.serve({accessKey("key-1", testKey(0))});
  auto const recovered = kNow + 25h;
  CHECK(verifier.verify(validToken(recovered), recovered).has_value());
}

TEST_CASE("AccessVerifier - concurrent requests share one refresh")
{
  auto source = FakeKeySource{};
  source.serve({accessKey("key-1", testKey(0))});
  source.delay = 100ms;
  auto verifier = makeVerifier(source);
  auto const token = validToken(kNow);

  auto results = std::vector<std::future<bool>>{};

  for (int i = 0; i < 8; ++i)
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

  for (auto const* text : {"",
                           ".cloudflareaccess.com",
                           "cloudflareaccess.com",
                           "Household.cloudflareaccess.com",
                           "-team.cloudflareaccess.com",
                           "team-.cloudflareaccess.com",
                           "a.b.cloudflareaccess.com",
                           "team.cloudflareaccess.com.evil.test",
                           "127.0.0.1",
                           "team.cloudflareaccess.com:8443"})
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

  auto const first = verifier.verify(validToken(kNow), kNow);
  REQUIRE_FALSE(first.has_value());
  CHECK(first.error().code == Error::Code::Unavailable);
  CHECK(first.error().message.find("key endpoint threw") != std::string::npos);

  source.serve({accessKey("key-1", testKey(0))});
  auto const t1 = kNow + 2min;
  REQUIRE(verifier.verify(validToken(t1), t1).has_value());

  // A stale cache whose refresh throws keeps serving.
  source.throwOnFetch();
  auto const t2 = kNow + 2h;
  CHECK(verifier.verify(validToken(t2), t2).has_value());
  CHECK(source.fetches == 3);
}

TEST_CASE("AccessVerifier - a key rotated while refreshes fail is Unavailable, then accepted after recovery")
{
  auto source = FakeKeySource{};
  source.serve({accessKey("key-1", testKey(0))});
  auto verifier = makeVerifier(source);
  REQUIRE(verifier.verify(validToken(kNow), kNow).has_value());

  source.fail();
  auto const t1 = kNow + 2min;
  auto const rotated = verifier.verify(validToken(t1, "key-2", 1), t1);
  REQUIRE_FALSE(rotated.has_value());
  CHECK(rotated.error().code == Error::Code::Unavailable);

  // The cached key still works during the outage.
  CHECK(verifier.verify(validToken(t1 + 10s), t1 + 10s).has_value());

  source.serve({accessKey("key-1", testKey(0)), accessKey("key-2", testKey(1))});
  auto const t2 = t1 + 2min;
  CHECK(verifier.verify(validToken(t2, "key-2", 1), t2).has_value());

  // Once refreshes succeed again, a key that is still unknown is a bad token.
  auto const unknown = verifier.verify(validToken(t2 + 2min, "key-9"), t2 + 2min);
  REQUIRE_FALSE(unknown.has_value());
  CHECK(unknown.error().code == Error::Code::Unauthenticated);
}
