// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "../app/admin/AdminOptions.h"

#include <catch2/catch_test_macros.hpp>

#include <initializer_list>
#include <vector>

namespace
{
  nest::Result<nest::admin::SetupOptions> parse(std::initializer_list<char const*> const arguments)
  {
    auto argv = std::vector<char const*>{"nest-admin"};
    argv.insert(argv.end(), arguments);
    return nest::admin::parseAdminOptions(argv);
  }

  void requireInputError(nest::Result<nest::admin::SetupOptions> const& res)
  {
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == nest::Error::Code::InvalidInput);
  }
} // namespace

TEST_CASE("parseAdminOptions - accepts a complete setup command in any flag order")
{
  auto const res = parse({"--db",
                          "/var/lib/nest/test/nest.sqlite",
                          "setup",
                          "--actor",
                          "a@example.test",
                          "--budget",
                          "100000",
                          "--start-month",
                          "2027-01"});
  REQUIRE(res.has_value());
  CHECK(res->databasePath == "/var/lib/nest/test/nest.sqlite");
  CHECK(res->initialBudget == 100'000);
  CHECK(res->actor == "a@example.test");
  CHECK(res->timeZone == "Asia/Tokyo");
  CHECK(res->baseCurrency == nest::Currency::Jpy);
}

TEST_CASE("parseAdminOptions - the budget is already in minor units of the chosen currency")
{
  auto const setup = [](char const* code)
  {
    return parse({"--db",
                  "x.sqlite",
                  "setup",
                  "--start-month",
                  "2027-01",
                  "--currency",
                  code,
                  "--budget",
                  "12345",
                  "--actor",
                  "a"});
  };
  auto const res = setup("GBP");
  REQUIRE(res.has_value());
  CHECK(res->initialBudget == 12345);
  CHECK(res->baseCurrency == nest::Currency::Gbp);
  requireInputError(setup("gbp"));
  requireInputError(setup("XXX"));
}

TEST_CASE("parseAdminOptions - unknown options are rejected instead of ignored")
{
  requireInputError(parse(
    {"--db", "x.sqlite", "setup", "--start-month", "2027-01", "--budget", "1", "--actor", "a", "--dry-run", "true"}));
}

TEST_CASE("parseAdminOptions - repeated options are rejected instead of overwritten")
{
  requireInputError(parse(
    {"--db", "x.sqlite", "setup", "--start-month", "2027-01", "--budget", "1", "--budget", "42", "--actor", "a"}));
}

TEST_CASE("parseAdminOptions - missing, empty, or malformed values are rejected")
{
  requireInputError(parse({"--db", "x.sqlite", "setup", "--start-month", "2027-01", "--budget", "1"}));
  requireInputError(parse({"--db", "", "setup", "--start-month", "2027-01", "--budget", "1", "--actor", "a"}));
  requireInputError(parse({"--db", "x.sqlite", "setup", "--start-month", "2027-13", "--budget", "1", "--actor", "a"}));
  requireInputError(
    parse({"--db", "x.sqlite", "setup", "--start-month", "2027-01", "--budget", "1e5", "--actor", "a"}));
  requireInputError(parse({"--db", "x.sqlite", "setup", "--start-month", "2027-01", "--budget", "-1", "--actor", "a"}));
  requireInputError(
    parse({"--db", "x.sqlite", "setup", "--start-month", "2027-01", "--budget", "100000001", "--actor", "a"}));
  requireInputError(parse({"--db", "x.sqlite", "setup", "--start-month", "2027-01", "--budget", "1", "--actor"}));
}

TEST_CASE("parseAdminOptions - exactly one known command is required")
{
  requireInputError(parse({"--db", "x.sqlite", "--start-month", "2027-01", "--budget", "1", "--actor", "a"}));
  requireInputError(
    parse({"--db", "x.sqlite", "restore", "--start-month", "2027-01", "--budget", "1", "--actor", "a"}));
  requireInputError(
    parse({"--db", "x.sqlite", "setup", "setup", "--start-month", "2027-01", "--budget", "1", "--actor", "a"}));
}

TEST_CASE("parseAdminOptions - an option is never taken as the previous option's value")
{
  requireInputError(
    parse({"--db", "x.sqlite", "setup", "--start-month", "2027-01", "--budget", "1", "--actor", "--dry-run"}));
}
