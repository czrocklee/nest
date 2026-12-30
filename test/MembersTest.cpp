// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Members.h>

#include "AccessTestSupport.h"
#include "TestSupport.h"
#include <nest/Error.h>

#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>

#include <fstream>
#include <ios>
#include <string>
#include <utility>

using nest::Error;
using nest::Members;
using nest::test::codeOf;
using nest::test::kNow;

namespace
{
  std::string tokenFor(std::string email)
  {
    auto spec = nest::test::validSpec(kNow);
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

TEST_CASE("Members - loads a complete file and rejects a NUL tail or missing file")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = directory.path() / "members.json";
  auto file = std::ofstream{path, std::ios::binary};
  file << R"({"a@example.test": "一二三四五六七八九十AB"})" << '\n';
  file.flush();
  REQUIRE(file.good());

  auto const res = Members::load(path);
  REQUIRE(res.has_value());
  CHECK(res->find("a@example.test").has_value());

  file << '\0' << "trailing";
  file.close();
  REQUIRE(file.good());
  CHECK(codeOf(Members::load(path)) == Error::Code::InvalidInput);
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
