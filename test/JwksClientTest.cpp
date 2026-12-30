// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/JwksClient.h>

#include "AccessTestSupport.h"
#include "TestSupport.h"
#include <nest/AccessVerifier.h>
#include <nest/Error.h>

#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>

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
  auto const token = nest::test::signToken(key, nest::test::validSpec(nest::test::kNow));
  CHECK(verifier.verify(token, nest::test::kNow).has_value());
}

TEST_CASE("parseAccessKeys - a set with no usable key is Unavailable")
{
  for (auto const* json : {R"({"keys": []})", R"({"keys": [{"kid": "ec", "kty": "EC"}]})", R"(not json)", R"({})"})
  {
    INFO(json);
    CHECK(nest::test::codeOf(nest::parseAccessKeys(json)) == nest::Error::Code::Unavailable);
  }
}
