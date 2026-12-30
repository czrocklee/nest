// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/MemoryStore.h>

#include "LedgerFixture.h"
#include "TestSupport.h"
#include <nest/Error.h>

#include <SQLiteCpp/Statement.h>
#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <string>

using namespace std::chrono_literals;
using nest::Error;
using nest::LifeEvent;
using nest::MemoryStore;
using nest::MonthMemory;
using nest::test::codeOf;
using nest::test::countRows;
using nest::test::LedgerFixture;
using nest::test::requestId;

namespace
{
  constexpr auto kJanuary = 2027y / std::chrono::January;
  constexpr auto kToday = 2027y / std::chrono::February / 10d;

  LifeEvent trip()
  {
    return {.id = requestId(1), .title = "Trip", .note = "By train", .startsOn = "2027-01-31", .endsOn = "2027-02-01"};
  }

  void linkToTrip(LedgerFixture& ledger, std::int64_t const id)
  {
    auto link = SQLite::Statement{ledger.connection(), "UPDATE expense SET event_id = ? WHERE id = ?"};
    link.bind(1, trip().id);
    link.bind(2, id);
    REQUIRE(link.exec() == 1);
  }
} // namespace

TEST_CASE("MemoryStore - clearing a shared note keeps its version history")
{
  auto ledger = LedgerFixture{kJanuary};
  auto& connection = ledger.connection();
  auto store = MemoryStore{connection};
  auto const writer = ledger.writer(kToday);
  auto const note = MonthMemory{.month = "2027-01", .text = "Snow"};
  auto const clear = MonthMemory{.month = note.month, .text = "", .version = 1};
  CHECK(codeOf(store.putMonth(clear, writer)) == Error::Code::VersionConflict);
  auto const first = store.putMonth(note, writer).value();
  CHECK(first.version == 1);
  CHECK(store.putMonth(first, writer).value().version == 1);
  CHECK(store.putMonth(clear, ledger.writer(kToday, nest::test::kOtherActor)).value().version == 2);
  CHECK(codeOf(store.putMonth(note, writer)) == Error::Code::VersionConflict);
  CHECK(codeOf(store.putMonth(clear, writer)) == Error::Code::VersionConflict);

  auto const memories = store.list(kToday).value();
  CHECK(memories.epoch == ledger.epoch());
  REQUIRE(memories.notes.size() == 1);
  CHECK(memories.notes[0].month == note.month);
  CHECK(memories.notes[0].text.empty());
  CHECK(memories.notes[0].version == 2);
  CHECK(countRows(connection, "audit_log") == 3);
  CHECK(
    connection
      .execAndGet("SELECT actor || ' ' || entity_id || ' ' || before_json || ' ' || after_json "
                  "FROM audit_log WHERE command = 'memory.put' ORDER BY id DESC LIMIT 1")
      .getString() ==
    R"(b@example.test 2027-01 {"month":"2027-01","text":"Snow","version":1} {"month":"2027-01","text":"","version":2})");
}

TEST_CASE("MemoryStore - control characters survive the audit JSON round trip")
{
  auto ledger = LedgerFixture{kJanuary};
  auto& connection = ledger.connection();
  auto const note = MonthMemory{.month = "2027-01", .text = "Snow\x01\n雪"};
  REQUIRE(MemoryStore{connection}.putMonth(note, ledger.writer(kToday)).has_value());
  REQUIRE(countRows(connection, "audit_log WHERE command = 'memory.put' AND json_valid(after_json)") == 1);
  CHECK(connection.execAndGet("SELECT after_json ->> 'text' FROM audit_log WHERE command = 'memory.put'").getString() ==
        note.text);
}

TEST_CASE("MemoryStore - deleting a revised event closes its ID permanently")
{
  auto ledger = LedgerFixture{kJanuary};
  auto& connection = ledger.connection();
  auto store = MemoryStore{connection};
  auto const writer = ledger.writer(kToday);
  auto event = trip();
  event.version = 1;
  CHECK(codeOf(store.putEvent(event, writer)) == Error::Code::VersionConflict);
  CHECK(store.putEvent(trip(), writer).value() == event);
  CHECK(store.putEvent(event, writer).value() == event);
  CHECK(codeOf(store.putEvent(trip(), writer)) == Error::Code::VersionConflict);
  event.endsOn = "2027-02-03";
  auto const edited = store.putEvent(event, ledger.writer(kToday, nest::test::kOtherActor)).value();
  REQUIRE(edited.version == 2);
  CHECK(codeOf(store.putEvent(event, writer)) == Error::Code::VersionConflict);
  CHECK(codeOf(store.removeEvent(event.id, 1, writer)) == Error::Code::VersionConflict);
  CHECK(store.list(kToday).value().events.at(0) == edited);
  CHECK(store.removeEvent(event.id, 2, writer).value().version == 3);
  CHECK(codeOf(store.putEvent(trip(), writer)) == Error::Code::VersionConflict);
  event.version = 3;
  CHECK(codeOf(store.putEvent(event, writer)) == Error::Code::VersionConflict);
  CHECK(codeOf(store.removeEvent(event.id, 3, writer)) == Error::Code::VersionConflict);
  CHECK(store.list(kToday).value().events.empty());
  CHECK(countRows(connection, "audit_log") == 4);
  CHECK(connection
          .execAndGet("SELECT count(*) FROM audit_log WHERE command = 'event.put' "
                      "AND before_json ->> 'endsOn' = '2027-02-01' AND after_json ->> 'endsOn' = '2027-02-03'")
          .getInt() == 1);
  CHECK(
    connection
      .execAndGet("SELECT before_json FROM audit_log WHERE command = 'event.delete' "
                  "AND entity_id = before_json ->> 'id' AND after_json IS NULL")
      .getString() ==
    R"({"id":"00000000-0000-4000-8000-000000000001","title":"Trip","note":"By train","startsOn":"2027-01-31","endsOn":"2027-02-03","version":2})");
}

TEST_CASE("MemoryStore - the epoch and active ledger are checked before a change")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = MemoryStore{ledger.connection()};
  auto const early = ledger.writer(2026y / std::chrono::December / 31d);
  auto stale = early;
  stale.epoch = requestId(2);
  auto const note = MonthMemory{.month = "2027-01", .text = "Snow"};
  CHECK(codeOf(store.list(early.today)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(store.putMonth(note, early)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(store.putEvent(trip(), early)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(store.removeEvent(trip().id, 1, early)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(store.putMonth(note, stale)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.putEvent(trip(), stale)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.removeEvent(trip().id, 1, stale)) == Error::Code::LedgerRestored);
  CHECK(countRows(ledger.connection(), "audit_log") == 1);
}

TEST_CASE("MemoryStore - notes stop at this month but events can be in the future")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = MemoryStore{ledger.connection()};
  auto const writer = ledger.writer(kToday);

  for (auto const* month : {"2026-12", "2027-03", "2027-2", "2027-00"})
  {
    CAPTURE(month);
    CHECK(codeOf(store.putMonth({.month = month}, writer)) == Error::Code::InvalidInput);
  }

  auto event = trip();

  for (auto const* date : {"2026-12-31", "2027-02-02", "2027-01-32"})
  {
    CAPTURE(date);
    event.startsOn = date;
    CHECK(codeOf(store.putEvent(event, writer)) == Error::Code::InvalidInput);
  }

  event.startsOn = "2027-01-01";
  event.endsOn = "2027-02-29";
  CHECK(codeOf(store.putEvent(event, writer)) == Error::Code::InvalidInput);
  constexpr std::size_t kTitleLimit = 64;
  constexpr std::size_t kNoteLimit = 500;
  event.startsOn = event.endsOn = "2028-02-29";
  event.title = std::string(kTitleLimit - 1, 't') + "🏔";
  event.note = std::string(kNoteLimit - 1, 'x') + "雪";
  CHECK(codeOf(store.putMonth({.month = "2027-02", .text = event.note + "!"}, writer)) == Error::Code::InvalidInput);
  CHECK(store.putMonth({.month = "2027-02", .text = event.note}, writer).has_value());
  auto invalid = event;
  invalid.title.clear();
  CHECK(codeOf(store.putEvent(invalid, writer)) == Error::Code::InvalidInput);
  invalid.title = event.title + "!";
  CHECK(codeOf(store.putEvent(invalid, writer)) == Error::Code::InvalidInput);
  invalid = event;
  invalid.note += '!';
  CHECK(codeOf(store.putEvent(invalid, writer)) == Error::Code::InvalidInput);
  invalid = event;
  invalid.id[0] = 'A';
  CHECK(codeOf(store.putEvent(invalid, writer)) == Error::Code::InvalidInput);
  CHECK(store.putEvent(event, writer).has_value());
}

TEST_CASE("MemoryStore - each command rolls back when its audit insert fails")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = MemoryStore{ledger.connection()};
  auto const writer = ledger.writer(kToday);
  auto const original = store.putEvent(trip(), writer).value();
  auto changed = original;
  changed.title = "Revised";
  nest::test::failAuditInserts(ledger.connection());
  CHECK(codeOf(store.putMonth({.month = "2027-02", .text = "Snow"}, writer)) == Error::Code::Storage);
  CHECK(codeOf(store.putEvent(changed, writer)) == Error::Code::Storage);
  CHECK(codeOf(store.removeEvent(original.id, 1, writer)) == Error::Code::Storage);
  auto const memories = store.list(kToday).value();
  CHECK(memories.notes.empty());
  CHECK(memories.events.at(0) == original);
}

TEST_CASE("MemoryStore - deleted expenses leave both summaries but still prevent event deletion")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = MemoryStore{ledger.connection()};
  auto const writer = ledger.writer(kToday);
  auto const event = store.putEvent(trip(), writer).value();
  constexpr std::int64_t kDeletedAmount = 777;
  ledger.spend(kDeletedAmount, kToday);
  linkToTrip(ledger, 1);
  CHECK(codeOf(store.removeEvent(event.id, 1, writer)) == Error::Code::InvalidInput);
  REQUIRE(ledger.remove(1, 1, kToday).has_value());
  CHECK(codeOf(store.removeEvent(event.id, 1, writer)) == Error::Code::InvalidInput);
  CHECK(store.list(kToday).value().totals.empty());

  constexpr auto kTripStart = kJanuary / 31d;
  constexpr std::int64_t kJanuaryAmount = 500;
  constexpr std::int64_t kRefund = -200;
  constexpr std::int64_t kOtherCategory = 30;
  constexpr std::int64_t kUnlinked = 10;
  ledger.spend(kJanuaryAmount, kTripStart);
  ledger.spend(kRefund, kToday);
  ledger.spend(kOtherCategory, kToday);
  ledger.spend(kUnlinked, kToday);
  ledger.connection().exec("UPDATE expense SET category_id = 2 WHERE amount = 30");

  for (auto const id : {2, 3, 4})
  {
    linkToTrip(ledger, id);
  }

  auto const memories = store.list(kToday).value();
  REQUIRE(memories.months.size() == 2);
  CHECK(memories.months[0].month == "2027-01");
  CHECK(memories.months[0].amount == 500);
  CHECK(memories.months[1].month == "2027-02");
  CHECK(memories.months[1].count == 3);
  CHECK(memories.months[1].amount == -160);
  REQUIRE(memories.totals.size() == 1);
  CHECK(memories.totals[0].eventId == event.id);
  CHECK(memories.totals[0].count == 3);
  CHECK(memories.totals[0].amount == 330);
}

TEST_CASE("MemoryStore - anniversary prefers the latest year, then a linked expense, then the newest entry")
{
  constexpr auto kStartMonth = 2025y / std::chrono::February;
  constexpr auto kTwoYearsAgo = kStartMonth / 10d;
  constexpr auto kLastYear = 2026y / std::chrono::February / 10d;
  constexpr auto kDayAfter = 2026y / std::chrono::February / 11d;
  auto ledger = LedgerFixture{kStartMonth};
  auto store = MemoryStore{ledger.connection()};
  REQUIRE(store.putEvent(trip(), ledger.writer(kToday)).has_value());
  constexpr std::int64_t kPlainExpense = 10;
  constexpr std::int64_t kCurrentYear = 20;
  constexpr std::int64_t kWrongDay = 30;
  ledger.spend(kPlainExpense, kLastYear);
  ledger.spend(kCurrentYear, kToday);
  ledger.spend(kWrongDay, kDayAfter);
  linkToTrip(ledger, 2);
  linkToTrip(ledger, 3);
  CHECK_FALSE(store.list(kToday).value().optAnniversary.has_value());

  constexpr std::int64_t kOlderTrip = 40;
  ledger.spend(kOlderTrip, kTwoYearsAgo);
  linkToTrip(ledger, 4);
  constexpr std::int64_t kFirstTripExpense = 50;
  constexpr std::int64_t kSecondTripExpense = 60;
  constexpr std::int64_t kLodge = 70;
  ledger.spend(kFirstTripExpense, kLastYear);
  ledger.spend(kSecondTripExpense, kLastYear);
  ledger.spend(kLodge, kLastYear);
  ledger.connection().exec("UPDATE expense SET note = 'Snow', merchant = 'Lodge' WHERE amount = 70");
  auto const anniversary = [&store]
  { return nest::test::requireValue(store.list(kToday).value().optAnniversary, "Expected an anniversary expense"); };
  auto const note = anniversary();
  CHECK(note.amount == 70);
  CHECK(note.spentOn == "2026-02-10");
  CHECK(note.optMerchant == "Lodge");
  CHECK(note.note == "Snow");
  CHECK_FALSE(note.optEventId.has_value());

  constexpr std::int64_t kFirstExpenseId = 5;
  constexpr std::int64_t kSecondExpenseId = 6;
  linkToTrip(ledger, kFirstExpenseId);
  linkToTrip(ledger, kSecondExpenseId);
  auto const linked = anniversary();
  CHECK(linked.amount == 60);
  CHECK(linked.optEventId == trip().id);
  CHECK_FALSE(linked.optMerchant.has_value());
  REQUIRE(ledger.remove(kSecondExpenseId, 1, kToday).has_value());
  auto const remaining = anniversary();
  CHECK(remaining.amount == 50);
}

TEST_CASE("MemoryStore - out-of-range totals fail even when monthly sums fit")
{
  auto ledger = LedgerFixture{kJanuary};
  auto store = MemoryStore{ledger.connection()};
  REQUIRE(store.putEvent(trip(), ledger.writer(kToday)).has_value());
  ledger.spend(1, kJanuary / 1d);
  ledger.connection().exec("PRAGMA ignore_check_constraints = ON");
  ledger.connection().exec("UPDATE expense SET amount = -9007199254740992");
  CHECK(codeOf(store.list(kToday)) == Error::Code::Internal);
  ledger.spend(1, kToday);
  ledger.connection().exec("UPDATE expense SET amount = 4503599627370496, category_id = id");
  REQUIRE(store.list(kToday).has_value());
  linkToTrip(ledger, 1);
  linkToTrip(ledger, 2);
  CHECK(codeOf(store.list(kToday)) == Error::Code::Internal);
}
