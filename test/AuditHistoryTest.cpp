// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/AuditHistory.h>

#include "LedgerFixture.h"
#include "TestSupport.h"
#include <nest/ExpenseStore.h>

#include <catch2/catch_test_macros.hpp>

#include <chrono>
#include <cstddef>
#include <string>
#include <vector>

using namespace std::chrono_literals;

namespace
{
  constexpr auto kStartMonth = 2027y / std::chrono::January;
  constexpr auto kDay = kStartMonth / 31d;

  std::vector<std::string> commandsOf(nest::AuditPage const& page)
  {
    auto commands = std::vector<std::string>{};

    for (auto const& entry : page.entries)
    {
      commands.push_back(entry.command);
    }

    return commands;
  }
} // namespace

TEST_CASE("readAuditPage - the latest command comes first, and recording only on request")
{
  auto ledger = nest::test::LedgerFixture{kStartMonth};
  auto const createdRes = ledger.create(
    {.requestId = nest::test::requestId(1), .amount = 1280, .categoryId = 1, .optMerchant = "Summit", .spentOn = kDay},
    kDay);
  REQUIRE(createdRes.has_value());
  REQUIRE(ledger.abandon(nest::test::requestId(2), kDay).has_value());
  REQUIRE(ledger.remove(createdRes->expense.id, 1, kDay).has_value());

  auto const changesRes = nest::readAuditPage(ledger.connection(), {}, false);
  REQUIRE(changesRes.has_value());
  CHECK(changesRes->optEpoch == ledger.epoch());
  REQUIRE(commandsOf(*changesRes) == std::vector<std::string>{"expense.delete", "ledger.setup"});
  CHECK_FALSE(changesRes->hasOlder);

  auto const& deletion = changesRes->entries.front();
  CHECK(deletion.actor == nest::test::kOtherActor);
  CHECK(deletion.at == "2027-01-31T00:00:00Z");

  auto const before = nest::test::requireValue(deletion.optBefore, "Missing expense snapshot before deletion");
  CHECK(before.contains(R"("merchant":"Summit")"));
  CHECK_FALSE(before.contains("deletedAt"));
  auto const after = nest::test::requireValue(deletion.optAfter, "Missing expense snapshot after deletion");
  CHECK(after.contains("deletedAt"));

  CHECK_FALSE(changesRes->entries.back().optBefore.has_value());

  auto const allRes = nest::readAuditPage(ledger.connection(), {}, true);
  REQUIRE(allRes.has_value());
  CHECK(commandsOf(*allRes) ==
        std::vector<std::string>{"expense.delete", "expense.abandon", "expense.create", "ledger.setup"});
}

TEST_CASE("readAuditPage - pages follow each other without a gap")
{
  auto ledger = nest::test::LedgerFixture{kStartMonth};

  constexpr std::size_t kExpectedPageSize = 50;
  // With the setup, two full pages.
  for (std::size_t i = 1; i < 2 * kExpectedPageSize; ++i)
  {
    ledger.spend(1, kDay);
  }

  auto const firstRes = nest::readAuditPage(ledger.connection(), {}, true);
  REQUIRE(firstRes.has_value());
  REQUIRE(firstRes->entries.size() == kExpectedPageSize);
  CHECK(firstRes->hasOlder);

  auto const secondRes = nest::readAuditPage(ledger.connection(), firstRes->entries.back().id, true);
  REQUIRE(secondRes.has_value());
  REQUIRE(secondRes->entries.size() == kExpectedPageSize);
  CHECK(secondRes->entries.front().id == firstRes->entries.back().id - 1);
  CHECK(secondRes->entries.back().command == "ledger.setup");
  CHECK_FALSE(secondRes->hasOlder);

  // A restore changes the ledger epoch without changing the setup audit entry.
  auto const restoredEpoch = nest::test::requestId(999);
  REQUIRE(restoredEpoch != ledger.epoch());
  ledger.connection().exec("UPDATE ledger SET epoch = '" + restoredEpoch + "'");
  auto const noneRes = nest::readAuditPage(ledger.connection(), secondRes->entries.back().id, true);
  REQUIRE(noneRes.has_value());
  CHECK(noneRes->entries.empty());
  CHECK(noneRes->optEpoch == restoredEpoch);
}
