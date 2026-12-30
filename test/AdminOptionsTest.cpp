// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "../app/admin/AdminOptions.h"

#include "TestSupport.h"
#include <nest/Currency.h>
#include <nest/Error.h>

#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>

#include <initializer_list>
#include <vector>

using nest::test::codeOf;

namespace
{
  nest::Result<nest::admin::SetupOptions> parse(std::initializer_list<char const*> const arguments)
  {
    auto argv = std::vector{"nest-admin"};
    argv.insert(argv.end(), arguments);
    return nest::admin::parseAdminOptions(argv);
  }
} // namespace

TEST_CASE("parseAdminOptions - accepts a complete setup command in any flag order")
{
  auto const res = parse({
    "--db",
    "/var/lib/nest/test/nest.sqlite",
    "setup",
    "--actor",
    "A@Example.TEST",
    "--budget",
    "100000",
    "--start-month",
    "2027-01",
    "--time-zone",
    "Europe/London",
  });
  REQUIRE(res.has_value());
  CHECK(res->databasePath == "/var/lib/nest/test/nest.sqlite");
  CHECK(res->initialBudget == 100'000);
  CHECK(res->actor == "a@example.test");
  CHECK(res->timeZone == "Europe/London");
  CHECK(res->baseCurrency == nest::Currency::Jpy);
}

TEST_CASE("parseAdminOptions - the budget is already in minor units of the chosen currency")
{
  auto const setup = [](char const* code)
  {
    return parse({
      "--db",
      "x.sqlite",
      "setup",
      "--start-month",
      "2027-01",
      "--currency",
      code,
      "--budget",
      "12345",
      "--actor",
      "a",
    });
  };
  auto const res = setup("GBP");
  REQUIRE(res.has_value());
  CHECK(res->initialBudget == 12345);
  CHECK(res->baseCurrency == nest::Currency::Gbp);
  CHECK(codeOf(setup("gbp")) == nest::Error::Code::InvalidInput);
  CHECK(codeOf(setup("XXX")) == nest::Error::Code::InvalidInput);
}

TEST_CASE("parseAdminOptions - refuses anything but one complete setup command")
{
  struct Case final
  {
    char const* label = nullptr;
    std::vector<char const*> arguments{};
  };

  for (auto const& [label, arguments] : std::vector<Case>{
         {.label = "an unknown option", .arguments = {"setup", "--budget", "1", "--actor", "a", "--dry-run", "true"}},
         {.label = "a repeated option", .arguments = {"setup", "--budget", "1", "--budget", "42", "--actor", "a"}},
         {.label = "a missing option", .arguments = {"setup", "--budget", "1"}},
         {.label = "an empty value", .arguments = {"setup", "--budget", "1", "--actor", ""}},
         {.label = "no value", .arguments = {"setup", "--budget", "1", "--actor"}},
         {.label = "an option for a value", .arguments = {"setup", "--budget", "1", "--actor", "--dry-run"}},
         {.label = "an exponent", .arguments = {"setup", "--budget", "1e5", "--actor", "a"}},
         {.label = "a negative budget", .arguments = {"setup", "--budget", "-1", "--actor", "a"}},
         {.label = "a budget over the limit", .arguments = {"setup", "--budget", "100000001", "--actor", "a"}},
         {.label = "invalid UTF-8", .arguments = {"setup", "--budget", "1", "--actor", "a\xFF"}},
         {.label = "no command", .arguments = {"--budget", "1", "--actor", "a"}},
         {.label = "another command", .arguments = {"restore", "--budget", "1", "--actor", "a"}},
         {.label = "two commands", .arguments = {"setup", "setup", "--budget", "1", "--actor", "a"}},
       })
  {
    INFO(label);
    auto argv = std::vector{"nest-admin", "--db", "x.sqlite", "--start-month", "2027-01"};
    argv.insert(argv.end(), arguments.begin(), arguments.end());
    CHECK(codeOf(nest::admin::parseAdminOptions(argv)) == nest::Error::Code::InvalidInput);
  }

  CHECK(codeOf(parse({"--db", "x.sqlite", "setup", "--start-month", "2027-13", "--budget", "1", "--actor", "a"})) ==
        nest::Error::Code::InvalidInput);
}
