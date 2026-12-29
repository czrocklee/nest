// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/AuditHistory.h>

#include "LedgerFixture.h"
#include <nest/ExpenseStore.h>

#include <catch2/catch_test_macros.hpp>

#include <chrono>
#include <string>
#include <vector>

using namespace std::chrono_literals;

namespace
{
  constexpr auto kDay = 2027y / std::chrono::January / 31d;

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
  auto ledger = nest::test::LedgerFixture{2027y / std::chrono::January};
  auto const created = ledger.create(
    {.requestId = nest::test::requestId(1), .amount = 1280, .categoryId = 1, .optMerchant = "Summit", .spentOn = kDay},
    kDay);
  REQUIRE(created.has_value());
  REQUIRE(ledger.abandon(nest::test::requestId(2), kDay).has_value());
  REQUIRE(ledger.remove(created->expense.id, 1, kDay).has_value());

  auto const changes = nest::readAuditPage(ledger.connection(), {}, false);
  REQUIRE(changes.has_value());
  CHECK(changes->optEpoch == ledger.epoch());
  CHECK(commandsOf(*changes) == std::vector<std::string>{"expense.delete", "ledger.setup"});
  CHECK_FALSE(changes->hasOlder);

  auto const& deletion = changes->entries.front();
  CHECK(deletion.actor == nest::test::kOtherActor);
  CHECK(deletion.at == "2027-01-31T00:00:00Z");
  REQUIRE(deletion.optBefore.has_value());
  CHECK(deletion.optBefore->contains(R"("merchant":"Summit")"));
  CHECK_FALSE(deletion.optBefore->contains("deletedAt"));
  REQUIRE(deletion.optAfter.has_value());
  CHECK(deletion.optAfter->contains("deletedAt"));
  CHECK_FALSE(changes->entries.back().optBefore.has_value());

  auto const all = nest::readAuditPage(ledger.connection(), {}, true);
  REQUIRE(all.has_value());
  CHECK(commandsOf(*all) ==
        std::vector<std::string>{"expense.delete", "expense.abandon", "expense.create", "ledger.setup"});
}

TEST_CASE("readAuditPage - pages follow each other without a gap")
{
  auto ledger = nest::test::LedgerFixture{2027y / std::chrono::January};

  // With the setup, two full pages.
  for (std::size_t i = 1; i < 2 * nest::kAuditPageSize; ++i)
  {
    ledger.spend(1, kDay);
  }

  auto const first = nest::readAuditPage(ledger.connection(), {}, true);
  REQUIRE(first.has_value());
  CHECK(first->entries.size() == nest::kAuditPageSize);
  CHECK(first->hasOlder);

  auto const second = nest::readAuditPage(ledger.connection(), first->entries.back().id, true);
  REQUIRE(second.has_value());
  CHECK(second->entries.size() == nest::kAuditPageSize);
  CHECK(second->entries.front().id == first->entries.back().id - 1);
  CHECK(second->entries.back().command == "ledger.setup");
  CHECK_FALSE(second->hasOlder);

  // A restore changes the ledger epoch without changing the setup audit entry.
  auto const restoredEpoch = nest::test::requestId(999);
  REQUIRE(restoredEpoch != ledger.epoch());
  ledger.connection().exec("UPDATE ledger SET epoch = '" + restoredEpoch + "'");
  auto const none = nest::readAuditPage(ledger.connection(), second->entries.back().id, true);
  REQUIRE(none.has_value());
  CHECK(none->entries.empty());
  CHECK(none->optEpoch == restoredEpoch);
}
