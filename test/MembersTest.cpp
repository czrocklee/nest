// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Members.h>

#include "AccessTestSupport.h"
#include "TestSupport.h"
#include <nest/Error.h>
#include <nest/JwksClient.h>

#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>

#include <chrono>
#include <fstream>
#include <string>
#include <utility>

using nest::Error;
using nest::Members;
using nest::test::codeOf;

namespace
{
  auto const kNow = std::chrono::sys_days{std::chrono::year{2027} / 1 / 15} + std::chrono::hours{12};

  std::string tokenFor(std::string email)
  {
    auto spec = nest::test::TokenSpec{.optExpiresAt = kNow + nest::test::kTokenTtl};
    spec.optEmail = std::move(email);
    return nest::test::signToken(nest::test::testKey(0), spec);
  }
} // namespace

TEST_CASE("Members - parses the whitelist and matches emails case-insensitively")
{
  auto const res = Members::parse(R"({"Member.A@Example.Test": "A", "member.b@example.test": "B"})");
  REQUIRE(res.has_value());

  auto const member = nest::test::requireValue(
    res->find("MEMBER.A@example.test"), "Expected MEMBER.A@example.test to match the whitelist");
  CHECK(member.email == "member.a@example.test");
  CHECK(member.name == "A");
  CHECK_FALSE(res->find("other@example.test").has_value());
}

TEST_CASE("Members - rejects a malformed whitelist")
{
  for (auto const* json : {
         R"({})",
         R"([])",
         R"("a@example.test")",
         R"({"a@example.test": 1})",
         R"({"a@example.test": ""})",
         R"({"a@example.test": "a name longer than thirty-two bytes"})",
         R"({"not-an-email": "A"})",
         R"({"@example.test": "A"})",
         R"({"a@": "A"})",
         R"({"A@example.test": "A", "a@example.test": "B"})",
         R"({"a@example.test": "A", "a@example.test": "B"})",
         R"({"a@example.test": "A"}{"b@example.test": "B"})",
         R"({"a@example.test": "A"} trailing)",
         R"({"a@example.test": null})",
         R"({"a@example.test": "A")",
       })
  {
    INFO(json);
    CHECK(codeOf(Members::parse(json)) == Error::Code::InvalidInput);
  }
}

TEST_CASE("Members - loads from a file and reports an unreadable one")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = directory.path() / "members.json";
  std::ofstream{path} << R"({"a@example.test": "A"})";

  auto const res = Members::load(path);
  REQUIRE(res.has_value());
  CHECK(res->find("a@example.test").has_value());

  CHECK(codeOf(Members::load(directory.path() / "missing.json")) == Error::Code::InvalidInput);
}

TEST_CASE("admitMember - admits members, forbids other verified emails, passes verifier errors through")
{
  auto source = nest::test::FakeKeySource{};
  source.serve({nest::test::accessKey("key-1", nest::test::testKey(0))});
  auto verifier = nest::AccessVerifier{nest::test::kTeamDomain, nest::test::kAudience, source.fetcher()};
  auto const members = Members::parse(R"({"member.a@example.test": "A"})").value();

  auto const admittedRes = nest::admitMember(verifier, members, tokenFor("Member.A@example.test"), kNow);
  REQUIRE(admittedRes.has_value());
  CHECK(admittedRes->name == "A");

  CHECK(codeOf(nest::admitMember(verifier, members, tokenFor("someone@example.test"), kNow)) == Error::Code::Forbidden);
  CHECK(codeOf(nest::admitMember(verifier, members, "", kNow)) == Error::Code::Unauthenticated);
}

TEST_CASE("parseAccessKeys - keeps RS256 RSA keys with a key ID, as Cloudflare publishes them")
{
  auto const& key = nest::test::testKey(0);
  auto const rsa = nest::test::jwk("key-1", key).dump();
  auto const json =
    R"({"keys": [)" + rsa + "," + R"({"kid": "ec", "kty": "EC", "crv": "P-256", "x": "AA", "y": "AA"},)" +
    R"({"kty": "RSA", "e": ")" + key.exponent + R"(", "n": ")" + key.modulus + R"("},)" +
    R"({"kid": "rs512", "kty": "RSA", "alg": "RS512", "e": ")" + key.exponent + R"(", "n": ")" + key.modulus +
    R"("}],)" + R"("public_cert": {"kid": "key-1", "cert": "unused"}, "public_certs": []})";

  auto const res = nest::parseAccessKeys(json);
  REQUIRE(res.has_value());
  REQUIRE(res->size() == 1);
  CHECK(res->front().keyId == "key-1");

  // The PEM built from n/e verifies a token signed with the private key.
  auto source = nest::test::FakeKeySource{};
  source.serve(*res);
  auto verifier = nest::AccessVerifier{nest::test::kTeamDomain, nest::test::kAudience, source.fetcher()};
  CHECK(verifier.verify(tokenFor("member.a@example.test"), kNow).has_value());
}

TEST_CASE("parseAccessKeys - a set with no usable key is Unavailable")
{
  for (auto const* json : {R"({"keys": []})", R"({"keys": [{"kid": "ec", "kty": "EC"}]})", R"(not json)", R"({})"})
  {
    INFO(json);
    CHECK(codeOf(nest::parseAccessKeys(json)) == Error::Code::Unavailable);
  }
}
