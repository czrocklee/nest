// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/ExpenseStore.h>

#include "LedgerFixture.h"

#include <catch2/catch_test_macros.hpp>

#include <algorithm>
#include <functional>
#include <iterator>
#include <optional>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using nest::Currency;
using nest::Error;
using nest::ExpenseDraft;
using nest::test::codeOf;
using nest::test::countRows;
using nest::test::LedgerFixture;
using nest::test::requestId;

namespace
{
  constexpr auto kDecember = 2026y / std::chrono::December;
  constexpr auto kToday = 2027y / std::chrono::January / 31d;

  ExpenseDraft draft(int const id = 1)
  {
    return ExpenseDraft{.requestId = requestId(id),
                        .amount = 1280,
                        .categoryId = 1,
                        .optMerchant = "Summit",
                        .note = "",
                        .spentOn = kToday};
  }

  nest::ExpenseUpdate change(std::int64_t const version = 1)
  {
    return nest::ExpenseUpdate{.version = version,
                               .amount = -500,
                               .categoryId = 2,
                               .optMerchant = "Kiosk",
                               .note = "n",
                               .spentOn = 2027y / std::chrono::January / 19d};
  }

  std::string addEvent(SQLite::Database& connection, int const n)
  {
    auto const id = requestId(n);
    connection.exec("INSERT INTO life_event (id, title, starts_on, ends_on) VALUES ('" + id +
                    "', 'Trip', '2027-01-01', '2027-01-03')");
    return id;
  }

  std::string dump(SQLite::Database& connection)
  {
    return nest::test::rowsAndAuditCount(
      connection,
      "expense",
      "id, request_hash, amount, currency, original_amount, rate_micro, rate_date, "
      "category_id, merchant, note, spent_on, event_id, version, updated_by, updated_at, deleted_at");
  }
} // namespace

TEST_CASE("ExpenseStore - creation writes the entry and one audit record")
{
  auto ledger = LedgerFixture{kDecember};
  auto const res = ledger.create(draft(), kToday);
  REQUIRE(res.has_value());
  CHECK_FALSE(res->isReplay);
  CHECK(res->expense.version == 1);
  CHECK(res->expense.spentOn == "2027-01-31");
  CHECK(res->expense.createdBy == nest::test::kActor);

  auto& connection = ledger.connection();
  CHECK(countRows(connection, "expense") == 1);
  CHECK(countRows(connection, "audit_log WHERE command = 'expense.create'") == 1);
  CHECK(
    connection.execAndGet("SELECT after_json ->> 'amount' FROM audit_log WHERE command = 'expense.create'").getInt() ==
    1280);
  CHECK(connection.execAndGet("SELECT entity_id FROM audit_log WHERE command = 'expense.create'").getString() ==
        std::to_string(res->expense.id));
}

TEST_CASE("ExpenseStore - a replay writes nothing and returns the current state")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  REQUIRE(ledger.create(draft(), kToday).has_value());

  // Edited, soft-deleted, its category renamed; replayed on a later day.
  connection.exec("UPDATE expense SET spent_on = '2027-01-19', version = 3, deleted_at = '2027-02-01T00:00:00Z'");
  connection.exec("UPDATE category SET name = 'x', version = 2 WHERE id = 1");
  auto const before = dump(connection);

  for (auto const today : {kToday, 2027y / std::chrono::February / 1d, 2027y / std::chrono::May / 9d})
  {
    auto const res = ledger.create(draft(), today);
    REQUIRE(res.has_value());
    CHECK(res->isReplay);
    CHECK(res->expense.spentOn == "2027-01-19");
    CHECK(res->expense.version == 3);
    CHECK(res->expense.optDeletedAt.has_value());
  }

  CHECK(dump(connection) == before);
}

TEST_CASE("ExpenseStore - the same request ID with any other content or actor is a conflict")
{
  auto ledger = LedgerFixture{kDecember};
  REQUIRE(ledger.create(draft(), kToday).has_value());
  auto const before = dump(ledger.connection());

  auto variants = std::vector<ExpenseDraft>(6, draft());
  variants[0].amount = -1280;
  variants[1].categoryId = 2;
  variants[2].optMerchant.reset();
  variants[3].note = "x";
  variants[4].spentOn = 2027y / std::chrono::January / 30d;
  variants[5].optEventId = requestId(77);

  for (auto const& variant : variants)
  {
    auto const res = ledger.create(variant, kToday);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == Error::Code::RequestIdConflict);
  }

  auto const res = ledger.create(draft(), kToday, nest::test::kOtherActor);
  REQUIRE_FALSE(res.has_value());
  CHECK(res.error().code == Error::Code::RequestIdConflict);
  CHECK(dump(ledger.connection()) == before);
}

TEST_CASE("ExpenseStore - the request hash is the canonical form v1, computed independently")
{
  // Expected values come from Python's hashlib over the format in design §7.3.
  auto const cases = std::vector<std::pair<ExpenseDraft, std::string>>{
    {ExpenseDraft{
       .requestId = requestId(1), .amount = 1280, .categoryId = 1, .spentOn = 2027y / std::chrono::January / 31d},
     "af5abd9328fb530f469c0dd2780ad24dc0bb1d4a8c0264e287d4e4e500ac9dec"},
    {ExpenseDraft{.requestId = requestId(2),
                  .amount = 480,
                  .categoryId = 1,
                  .optMerchant = "7-11",
                  .spentOn = 2027y / std::chrono::January / 31d},
     "bfc403a3538442f473f10d6f46c51a54aa4fc33a8a37d5c7ef796f8aaedd474f"},
    {ExpenseDraft{.requestId = requestId(3),
                  .amount = 2300,
                  .categoryId = 5,
                  .optMerchant = "Market \"河畔\"",
                  .note = "牛奶 \\ 🥛",
                  .spentOn = 2026y / std::chrono::December / 1d},
     "25d860317f76bc3aeb974775281adfce901571b01acce372c1ae4de381d2c9b1"},
    {ExpenseDraft{.requestId = requestId(4),
                  .amount = -10000,
                  .categoryId = 3,
                  .note = "退款",
                  .spentOn = 2027y / std::chrono::January / 2d},
     "e2cd55877a953913309bc4474ae2c32b5330e9e14db97e5b3889911065fdbd08"},
    {ExpenseDraft{.requestId = requestId(5),
                  .amount = 8650,
                  .currency = nest::Currency::Cny,
                  .categoryId = 3,
                  .spentOn = 2027y / std::chrono::January / 2d},
     "67e9e0f7f85147aca2547a54b1306094dbffb8ee6ea7f94d9c108fb4592542f6"},
  };
  auto ledger = LedgerFixture{kDecember};

  for (auto const& [entry, hash] : cases)
  {
    REQUIRE(
      ledger.create(entry, kToday, nest::test::kActor, nest::ExchangeRate{.micro = 1, .date = kToday}).has_value());
    CHECK(countRows(ledger.connection(), "expense WHERE request_hash = '" + hash + "'") == 1);
  }
}

TEST_CASE("ExpenseStore - an event is part of a payment request but replay returns the current association")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const first = addEvent(connection, 91);
  auto const second = addEvent(connection, 92);
  connection.exec("INSERT INTO bill (category_id, merchant, amount) VALUES (1, 'Summit', 1280)");
  auto payment = draft();
  payment.optBillId = 1;
  payment.optEventId = first;
  auto const created = ledger.create(payment, kToday);
  REQUIRE(created.has_value());
  CHECK(created->expense.optEventId == first);
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'expense.create' AND after_json ->> 'eventId' = '" + first + "'") == 1);

  auto changed = payment;
  changed.optEventId = second;
  CHECK(codeOf(ledger.create(changed, kToday)) == Error::Code::RequestIdConflict);
  changed = payment;
  changed.optBillId.reset();
  CHECK(codeOf(ledger.create(changed, kToday)) == Error::Code::RequestIdConflict);

  auto update = change();
  update.optEventId = second;
  REQUIRE(ledger.update(1, update, kToday).has_value());
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'expense.update' AND before_json ->> 'eventId' = '" + first +
                    "' AND after_json ->> 'eventId' = '" + second + "'") == 1);
  connection.exec("UPDATE life_event SET deleted_at = 'x' WHERE id = '" + first + "'");
  auto const before = dump(connection);
  auto const replay = ledger.create(payment, kToday);
  REQUIRE(replay.has_value());
  CHECK(replay->isReplay);
  CHECK(replay->expense.optEventId == second);
  CHECK(dump(connection) == before);

  auto const cleared = ledger.update(1, change(2), kToday);
  REQUIRE(cleared.has_value());
  CHECK_FALSE(cleared->optEventId.has_value());
  CHECK(countRows(connection, "expense WHERE event_id IS NULL") == 1);
}

TEST_CASE("ExpenseStore - only active events can receive expenses")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const deleted = addEvent(connection, 91);
  connection.exec("UPDATE life_event SET deleted_at = 'x'");
  REQUIRE(ledger.create(draft(), kToday).has_value());
  auto store = nest::ExpenseStore{connection};
  auto const before = dump(connection);
  for (auto const& id : {deleted, requestId(92)})
  {
    auto entry = draft(2);
    entry.optEventId = id;
    CHECK(codeOf(ledger.create(entry, kToday)) == Error::Code::InvalidInput);
    auto update = change();
    update.optEventId = id;
    CHECK(codeOf(ledger.update(1, update, kToday)) == Error::Code::InvalidInput);
    auto const assignment = nest::EventAssignment{.eventId = id, .expenses = {{1, 1}}};
    CHECK(codeOf(store.assignEvent(assignment, ledger.writer(kToday))) == Error::Code::InvalidInput);
    CHECK(codeOf(store.listEvent(id, kToday.year() / kToday.month())) == Error::Code::InvalidInput);
  }
  CHECK(dump(connection) == before);
}

TEST_CASE("ExpenseStore - an entry in yuan is stored in yen with the sum and the rate it came from")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const rate = nest::ExchangeRate{.micro = 24'091'000, .date = 2027y / std::chrono::January / 29d};
  auto yuan = draft();
  yuan.amount = 8650;
  yuan.currency = nest::Currency::Cny;

  // Without a rate nothing is stored, but an ID that is taken or a date that is
  // refused is said all the same.
  auto const before = dump(connection);
  CHECK(codeOf(ledger.create(yuan, kToday)) == Error::Code::Unavailable);
  auto late = yuan;
  late.spentOn = 2027y / std::chrono::February / 1d;
  CHECK(codeOf(ledger.create(late, kToday)) == Error::Code::InvalidInput);
  auto huge = yuan;
  huge.amount = 50'000'000;
  CHECK(codeOf(ledger.create(huge, kToday, nest::test::kActor, rate)) == Error::Code::InvalidInput);
  CHECK(dump(connection) == before);

  auto const res = ledger.create(yuan, kToday, nest::test::kActor, rate);
  REQUIRE(res.has_value());
  CHECK(res->expense.amount == 2084);
  constexpr auto kStored = "amount = 2084 AND currency = 'CNY' AND original_amount = 8650 AND rate_micro = 24091000 "
                           "AND rate_date = '2027-01-29'";
  CHECK(countRows(connection, std::string{"expense WHERE "} + kStored) == 1);
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'expense.create' AND after_json ->> 'amount' = 2084 AND "
                  "after_json ->> 'currency' = 'CNY' AND after_json ->> 'originalAmount' = 8650 AND "
                  "after_json ->> 'rateMicro' = 24091000 AND after_json ->> 'rateDate' = '2027-01-29'") == 1);

  // A replay needs no rate and ignores a newer one.
  auto const store = nest::ExpenseStore{connection};
  CHECK(store.needsRate(yuan.requestId) == false);
  CHECK(store.needsRate(nest::test::requestId(77)) == true);

  for (auto const& optRate :
       {std::optional<nest::ExchangeRate>{}, std::optional{nest::ExchangeRate{.micro = 1, .date = kToday}}})
  {
    auto const replayRes = ledger.create(yuan, kToday, nest::test::kActor, optRate);
    REQUIRE(replayRes.has_value());
    CHECK(replayRes->isReplay);
    CHECK(replayRes->expense.amount == 2084);
    REQUIRE(replayRes->expense.optConversion.has_value());
    CHECK(replayRes->expense.optConversion->originalAmount == 8650);
    CHECK(replayRes->expense.optConversion->rate.micro == 24'091'000);
    CHECK(replayRes->expense.optConversion->rate.date == rate.date);
  }

  auto yen = yuan;
  yen.currency = nest::Currency::Jpy;
  CHECK(codeOf(ledger.create(yen, kToday)) == Error::Code::RequestIdConflict);

  // Deleting and restoring keep all of it.
  REQUIRE(ledger.remove(1, 1, kToday).has_value());
  REQUIRE(ledger.restore(1, 2, kToday).has_value());
  CHECK(countRows(connection, std::string{"expense WHERE "} + kStored) == 1);
}

TEST_CASE("ExpenseStore - an entry in yuan keeps its rate until its sum or date changes")
{
  auto ledger = LedgerFixture{kDecember};
  auto const old = nest::ExchangeRate{.micro = 24'000'000, .date = 2027y / std::chrono::January / 29d};
  auto const recent = nest::ExchangeRate{.micro = 20'000'000, .date = kToday};
  auto yuan = draft();
  yuan.amount = 1000;
  yuan.currency = nest::Currency::Cny;
  REQUIRE(ledger.create(yuan, kToday, nest::test::kActor, old).has_value());

  auto version = 0;
  auto update = nest::ExpenseUpdate{
    .amount = 1000, .currency = nest::Currency::Cny, .categoryId = 2, .note = "n", .spentOn = kToday};
  auto const needsRate = [&] { return nest::ExpenseStore{ledger.connection()}.needsRate(1, update).value(); };
  auto const updated = [&](std::optional<nest::ExchangeRate> const& optRate)
  {
    update.version = ++version;
    return ledger.update(1, update, kToday, nest::test::kActor, optRate);
  };
  CHECK(updated(recent)->amount == 240);
  CHECK_FALSE(needsRate());
  CHECK(updated(std::nullopt)->optConversion->rate.micro == 24'000'000);

  update.amount = 2000;
  CHECK(needsRate());
  CHECK(updated(recent)->amount == 400);
  update.spentOn = 2027y / std::chrono::January / 30d;
  CHECK(needsRate());
  CHECK(updated(old)->amount == 480);

  update.amount = 3000;
  auto const noRateRes = updated(std::nullopt);
  REQUIRE_FALSE(noRateRes.has_value());
  CHECK(noRateRes.error().code == Error::Code::Unavailable);
  --version;

  update.currency = nest::Currency::Jpy;
  auto const yenRes = updated(recent);
  REQUIRE(yenRes.has_value());
  CHECK(yenRes->amount == 3000);
  CHECK(countRows(ledger.connection(),
                  "expense WHERE amount = 3000 AND currency = 'JPY' AND original_amount IS NULL AND "
                  "rate_micro IS NULL AND rate_date IS NULL") == 1);

  update.currency = nest::Currency::Cny;
  CHECK(needsRate());
  CHECK(updated(recent)->amount == 600);
}

TEST_CASE("ExpenseStore - switching foreign currency alone needs a new rate and replay returns the new price")
{
  auto ledger = LedgerFixture{kDecember, Currency::Eur};
  auto& connection = ledger.connection();
  auto const writer = ledger.writer(kToday);
  auto store = nest::ExpenseStore{connection};
  auto yen = draft();
  yen.amount = -1000;
  auto const created = store.create(yen, writer, nest::ExchangeRate{.micro = 6500, .date = kToday});
  REQUIRE(created.has_value());
  CHECK(created->expense.currency == Currency::Jpy);
  CHECK(created->expense.amount == -650);

  auto pounds = yen;
  pounds.currency = Currency::Gbp;
  CHECK(codeOf(store.create(pounds, writer, std::nullopt)) == Error::Code::RequestIdConflict);
  auto update = nest::ExpenseUpdate{.version = 1,
                                    .amount = -1000,
                                    .currency = Currency::Gbp,
                                    .categoryId = 1,
                                    .optMerchant = "Summit",
                                    .spentOn = kToday};
  CHECK(store.needsRate(1, update) == true);
  CHECK(codeOf(store.update(1, update, writer, std::nullopt)) == Error::Code::Unavailable);
  auto const changed = store.update(1, update, writer, nest::ExchangeRate{.micro = 1'150'000, .date = kToday});
  REQUIRE(changed.has_value());
  CHECK(changed->currency == Currency::Gbp);
  CHECK(changed->amount == -1150);
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'expense.update' AND before_json ->> 'currency' = 'JPY' "
                  "AND before_json ->> 'amount' = -650 AND after_json ->> 'currency' = 'GBP' "
                  "AND after_json ->> 'amount' = -1150") == 1);

  auto const replay = store.create(yen, writer, std::nullopt);
  REQUIRE(replay.has_value());
  CHECK(replay->isReplay);
  CHECK(replay->expense.currency == Currency::Gbp);
  CHECK(replay->expense.amount == -1150);
  REQUIRE(replay->expense.optConversion.has_value());
  CHECK(replay->expense.optConversion->originalAmount == -1000);
  CHECK(replay->expense.optConversion->rate.micro == 1'150'000);

  update.version = 2;
  CHECK(store.needsRate(1, update) == false);
  update.currency = Currency::Eur;
  auto const local = store.update(1, update, writer, std::nullopt);
  REQUIRE(local.has_value());
  CHECK(local->amount == -1000);
  CHECK_FALSE(local->optConversion.has_value());
  auto const listed = store.list(writer.currentMonth(), writer.currentMonth());
  REQUIRE(listed.has_value());
  REQUIRE(listed->rows.size() == 1);
  CHECK(listed->rows.front().currency == Currency::Eur);
  CHECK_FALSE(listed->rows.front().optConversion.has_value());
}

TEST_CASE("ExpenseStore - input and converted amount limits apply independently in base minor units")
{
  auto ledger = LedgerFixture{kDecember, Currency::Eur};
  auto const writer = ledger.writer(kToday);
  auto store = nest::ExpenseStore{ledger.connection()};
  auto entry = draft();
  auto const rate = nest::ExchangeRate{.micro = 200'000, .date = kToday};
  entry.currency = Currency::Eur;
  entry.amount = 10'000'001;
  CHECK(codeOf(store.create(entry, writer, std::nullopt)) == Error::Code::InvalidInput);
  entry.currency = Currency::Jpy;
  CHECK(codeOf(store.create(entry, writer, nest::ExchangeRate{.micro = 6500, .date = kToday})) ==
        Error::Code::InvalidInput);
  entry.currency = Currency::Cny;
  entry.amount = -50'000'001;
  CHECK(codeOf(store.create(entry, writer, rate)) == Error::Code::InvalidInput);
  entry.amount = -50'000'000;
  CHECK(codeOf(store.create(entry, writer, nest::ExchangeRate{.micro = 200'001, .date = kToday})) ==
        Error::Code::InvalidInput);
  auto const created = store.create(entry, writer, rate);
  REQUIRE(created.has_value());
  CHECK(created->expense.amount == -10'000'000);
}

TEST_CASE("ExpenseStore - a bill can be paid only in the ledger currency")
{
  auto ledger = LedgerFixture{kDecember, Currency::Eur};
  auto& connection = ledger.connection();
  auto const writer = ledger.writer(kToday);
  auto store = nest::ExpenseStore{connection};
  connection.exec("INSERT INTO bill (category_id, merchant, amount) VALUES (1, 'Summit', 1280)");
  auto payment = draft();
  payment.optBillId = 1;
  CHECK(codeOf(store.create(payment, writer, nest::ExchangeRate{.micro = 6500, .date = kToday})) ==
        Error::Code::InvalidInput);
  payment.currency = Currency::Eur;
  auto const paid = store.create(payment, writer, std::nullopt);
  REQUIRE(paid.has_value());
  CHECK(paid->expense.currency == Currency::Eur);
  CHECK(paid->expense.amount == 1280);
  CHECK_FALSE(paid->expense.optConversion.has_value());
}

TEST_CASE("ExpenseStore - the latest rate for the same currency pair will do for a week")
{
  auto ledger = LedgerFixture{kDecember};
  auto const store = nest::ExpenseStore{ledger.connection()};
  CHECK_FALSE(store.findRate({Currency::Cny, Currency::Jpy}, kToday)->has_value());

  for (auto const day : {20, 22})
  {
    auto yuan = draft(day);
    yuan.currency = nest::Currency::Cny;
    auto const date = 2027y / std::chrono::January / day;
    REQUIRE(
      ledger.create(yuan, kToday, nest::test::kActor, nest::ExchangeRate{.micro = day, .date = date}).has_value());
  }

  auto dollars = draft(23);
  dollars.currency = Currency::Usd;
  REQUIRE(ledger
            .create(dollars,
                    kToday,
                    nest::test::kActor,
                    nest::ExchangeRate{.micro = 23, .date = 2027y / std::chrono::January / 23d})
            .has_value());

  auto const microOn = [&](int const day, Currency const from = Currency::Cny, Currency const to = Currency::Jpy)
  {
    auto const res = store.findRate({from, to}, 2027y / std::chrono::January / day);
    REQUIRE(res.has_value());
    return res->transform([](nest::ExchangeRate const& rate) { return rate.micro; }).value_or(0);
  };
  CHECK(microOn(19) == 0);
  CHECK(microOn(20) == 20);
  CHECK(microOn(21) == 20);
  CHECK(microOn(22) == 22);
  CHECK(microOn(29) == 22);
  CHECK(microOn(30) == 0);
  CHECK(microOn(22, Currency::Usd) == 0);
  CHECK(microOn(29, Currency::Usd) == 23);
  CHECK(microOn(29, Currency::Usd, Currency::Eur) == 0);
  CHECK(microOn(29, Currency::Gbp) == 0);
}

TEST_CASE("ExpenseStore - refusals write nothing")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  connection.exec("INSERT INTO abandoned_request VALUES ('" + requestId(9) + "', 'a@example.test', 'x')");
  auto const before = dump(connection);

  auto unknown = draft();
  unknown.categoryId = 99;
  CHECK(codeOf(ledger.create(unknown, kToday)) == Error::Code::InvalidInput);

  auto tooEarly = draft();
  tooEarly.spentOn = 2026y / std::chrono::November / 30d;
  CHECK(codeOf(ledger.create(tooEarly, kToday)) == Error::Code::InvalidInput);

  auto tomorrow = draft();
  tomorrow.spentOn = 2027y / std::chrono::February / 1d;
  CHECK(codeOf(ledger.create(tomorrow, kToday)) == Error::Code::InvalidInput);

  CHECK(codeOf(ledger.create(draft(9), kToday)) == Error::Code::RequestAbandoned);
  CHECK(codeOf(ledger.create(draft(9), kToday, nest::test::kOtherActor)) == Error::Code::RequestIdConflict);

  CHECK(dump(connection) == before);

  auto firstDay = draft();
  firstDay.spentOn = kDecember / 1d;
  CHECK(ledger.create(firstDay, kToday).has_value());
}

TEST_CASE("ExpenseStore - an old epoch is refused even for a stored request")
{
  auto ledger = LedgerFixture{kDecember};
  REQUIRE(ledger.create(draft(), kToday).has_value());
  auto old = ledger.writer(kToday);
  old.epoch = requestId(77);
  auto const res = nest::ExpenseStore{ledger.connection()}.create(draft(), old, std::nullopt);
  REQUIRE_FALSE(res.has_value());
  CHECK(res.error().code == Error::Code::LedgerRestored);
}

TEST_CASE("ExpenseStore - a ledger that is absent or not started refuses entries")
{
  auto ledger = LedgerFixture{2027y / std::chrono::February};
  auto const notStartedRes = ledger.create(draft(), kToday);
  REQUIRE_FALSE(notStartedRes.has_value());
  CHECK(notStartedRes.error().code == Error::Code::LedgerNotStarted);

  ledger.connection().exec("DELETE FROM ledger");
  auto const absentRes = ledger.create(draft(), kToday);
  REQUIRE_FALSE(absentRes.has_value());
  CHECK(absentRes.error().code == Error::Code::LedgerNotInitialized);
}

TEST_CASE("ExpenseStore - a failure on the final audit insert rolls back the entry")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const before = dump(connection);
  nest::test::failAuditInserts(connection);
  CHECK(codeOf(ledger.create(draft(), kToday)) == Error::Code::Storage);
  CHECK(dump(connection) == before);
}

TEST_CASE("ExpenseStore - list returns one month, newest first, without deleted entries")
{
  auto ledger = LedgerFixture{kDecember};
  ledger.spend(100, kDecember / 31d);
  ledger.spend(200, 2027y / std::chrono::January / 1d);
  ledger.spend(300, kToday);
  ledger.spend(400, 2027y / std::chrono::January / 1d);
  ledger.spend(500, kToday);
  ledger.connection().exec("UPDATE expense SET deleted_at = 'x' WHERE amount = 500");

  auto const store = nest::ExpenseStore{ledger.connection()};
  auto const january = 2027y / std::chrono::January;
  auto const res = store.list(january, january);
  REQUIRE(res.has_value());
  CHECK(res->optEpoch == ledger.epoch());
  REQUIRE(res->rows.size() == 3);
  CHECK(res->rows[0].amount == 300);
  CHECK(res->rows[1].amount == 400);
  CHECK(res->rows[2].amount == 200);

  for (auto const month : {2026y / std::chrono::November, 2027y / std::chrono::February})
  {
    auto const outsideRes = store.list(month, january);
    REQUIRE_FALSE(outsideRes.has_value());
    CHECK(outsideRes.error().code == Error::Code::InvalidInput);
  }
}

TEST_CASE("ExpenseStore - one event assignment spans months and audits the resulting versions once")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const id = addEvent(connection, 91);
  auto store = nest::ExpenseStore{connection};
  ledger.spend(100, kDecember / 31d);
  ledger.spend(200, kToday);
  ledger.spend(300, kToday);
  REQUIRE(ledger.update(2, change(), kToday).has_value());
  auto const writer = ledger.writer(kToday, nest::test::kOtherActor);
  auto const assignment = nest::EventAssignment{.eventId = id, .expenses = {{1, 1}, {2, 2}}};
  REQUIRE(store.assignEvent(assignment, writer) == 2);
  CHECK(countRows(connection,
                  "expense WHERE event_id = '" + id +
                    "' AND updated_by = 'b@example.test' "
                    "AND updated_at = '2027-01-31T00:00:00Z'") == 2);
  CHECK(countRows(connection, "audit_log WHERE command = 'event.assign'") == 1);
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'event.assign' AND entity_id = '" + id +
                    "' AND after_json ->> 'eventId' = entity_id AND json_array_length(after_json, '$.expenses') = 2 "
                    "AND after_json ->> '$.expenses[0].id' = 1 AND after_json ->> '$.expenses[0].version' = 2 "
                    "AND after_json ->> '$.expenses[1].id' = 2 AND after_json ->> '$.expenses[1].version' = 3") == 1);

  auto const entries = store.listEvent(id, writer.currentMonth());
  REQUIRE(entries.has_value());
  CHECK(entries->optEpoch == ledger.epoch());
  REQUIRE(entries->rows.size() == 2);
  CHECK(entries->rows.front().amount == -500);
  CHECK(entries->rows.front().version == 3);
  CHECK(entries->rows.front().optEventId == id);
  CHECK(entries->rows.back().amount == 100);
  CHECK(entries->rows.back().version == 2);
  REQUIRE(ledger.remove(2, 3, kToday).has_value());
  auto const live = store.listEvent(id, writer.currentMonth());
  REQUIRE(live.has_value());
  REQUIRE(live->rows.size() == 1);
  CHECK(live->rows.front().id == 1);
  auto const restored = ledger.restore(2, 4, kToday);
  REQUIRE(restored.has_value());
  CHECK(restored->optEventId == id);
}

TEST_CASE("ExpenseStore - a conflicting row or failed audit rolls back the whole assignment")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const id = addEvent(connection, 91);
  auto store = nest::ExpenseStore{connection};
  ledger.spend(100, kToday);
  ledger.spend(200, kToday);
  ledger.spend(300, kToday);
  REQUIRE(ledger.remove(3, 1, kToday).has_value());
  auto assigned = draft();
  assigned.optEventId = addEvent(connection, 92);
  REQUIRE(ledger.create(assigned, kToday).has_value());
  auto const writer = ledger.writer(kToday);
  auto const before = dump(connection);
  auto assignment = nest::EventAssignment{.eventId = id, .expenses = {{1, 1}, {2, 1}}};
  auto old = writer;
  old.epoch = requestId(77);
  CHECK(codeOf(store.assignEvent(assignment, old)) == Error::Code::LedgerRestored);

  for (auto const row : std::vector<nest::ExpenseVersion>{{2, 2}, {3, 2}, {4, 1}, {99, 1}})
  {
    assignment.expenses.back() = row;
    CHECK(codeOf(store.assignEvent(assignment, writer)) == Error::Code::VersionConflict);
    CHECK(dump(connection) == before);
  }

  assignment.expenses.back() = {2, 1};
  nest::test::failAuditInserts(connection);
  CHECK(codeOf(store.assignEvent(assignment, writer)) == Error::Code::Storage);
  CHECK(dump(connection) == before);
}

TEST_CASE("ExpenseStore - search finds the entries that have every word, whatever month they are of")
{
  auto ledger = LedgerFixture{kDecember};
  auto id = 0;
  auto const spend =
    [&](
      std::int64_t const amount, std::optional<std::string> const& optMerchant, std::string const& note, auto const day)
  {
    auto entry = draft(++id);
    entry.amount = amount;
    entry.optMerchant = optMerchant;
    entry.note = note;
    entry.spentOn = day;
    REQUIRE(ledger.create(entry, kToday).has_value());
  };
  spend(100, "Summit", "", kDecember / 31d);
  spend(200, "7-Eleven", "summit card", kToday);
  spend(300, std::nullopt, "100% juice", kToday);
  spend(-40, "SUMMIT", "", kToday);
  spend(500, "Summit", "gone", kToday);
  ledger.connection().exec("UPDATE expense SET deleted_at = 'x' WHERE amount = 500");
  ledger.connection().exec("UPDATE category SET name = '超市_日用' WHERE id = 1");
  ledger.connection().exec("UPDATE expense SET category_id = 2 WHERE amount = 300");

  auto const amountsFor = [&](std::vector<std::string> const& words)
  {
    auto const res = nest::ExpenseStore{ledger.connection()}.search(words, kToday.year() / kToday.month());
    REQUIRE(res.has_value());
    auto amounts = std::vector<std::int64_t>{};
    std::ranges::transform(res->expenses, std::back_inserter(amounts), &nest::Expense::amount);
    CHECK(res->count == std::ssize(amounts));
    CHECK(res->amount == std::ranges::fold_left(amounts, std::int64_t{0}, std::plus{}));
    return amounts;
  };
  using Amounts = std::vector<std::int64_t>;
  CHECK(amountsFor({"sUmmit"}) == Amounts{-40, 200, 100}); // newest first
  CHECK(amountsFor({"summit", "eleven"}) == Amounts{200});
  CHECK(amountsFor({"市_日"}) == Amounts{-40, 200, 100});
  CHECK(amountsFor({"0%"}) == Amounts{300});

  // Nothing in a word stands for more than itself.
  for (auto const* const word : {"s%t", "S_mmit", "\\", "gone"})
  {
    CHECK(amountsFor({word}).empty());
  }
}

TEST_CASE("ExpenseStore - search lists the newest and counts all")
{
  auto ledger = LedgerFixture{kDecember};
  auto const rows = nest::kMaxFoundExpenses + 5;

  for (std::size_t i = 0; i < rows; ++i)
  {
    ledger.spend(1, i < 5 ? kDecember / 1d : kToday);
  }

  auto const january = kToday.year() / kToday.month();
  auto const word = ledger.connection().execAndGet("SELECT name FROM category WHERE id = 1").getString();
  auto const res = nest::ExpenseStore{ledger.connection()}.search({word}, january);
  REQUIRE(res.has_value());
  CHECK(res->expenses.size() == nest::kMaxFoundExpenses);
  CHECK(res->expenses.back().spentOn == "2027-01-31");
  CHECK(res->count == std::int64_t{rows});
  CHECK(res->amount == std::int64_t{rows});

  auto const earlyRes = nest::ExpenseStore{ledger.connection()}.search({word}, 2026y / std::chrono::November);
  REQUIRE_FALSE(earlyRes.has_value());
  CHECK(earlyRes.error().code == Error::Code::LedgerNotStarted);
}

TEST_CASE("ExpenseStore - an abandoned request can never be stored")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();

  // Abandoning again is a replay and writes nothing more.
  for (auto i = 0; i < 2; ++i)
  {
    auto const res = ledger.abandon(requestId(1), kToday);
    REQUIRE(res.has_value());
    CHECK_FALSE(res->has_value());
  }

  CHECK(countRows(connection, "abandoned_request") == 1);
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'expense.abandon' AND actor = 'a@example.test' AND entity_id = '" +
                    requestId(1) + "' AND after_json ->> 'requestId' = entity_id") == 1);

  auto const lateRes = ledger.create(draft(), kToday);
  REQUIRE_FALSE(lateRes.has_value());
  CHECK(lateRes.error().code == Error::Code::RequestAbandoned);

  auto const foreignRes = ledger.abandon(requestId(1), kToday, nest::test::kOtherActor);
  REQUIRE_FALSE(foreignRes.has_value());
  CHECK(foreignRes.error().code == Error::Code::RequestIdConflict);

  auto const conflictingRes = nest::ExpenseStore{connection}.findConflicting(requestId(1));
  REQUIRE(conflictingRes.has_value());
  CHECK_FALSE(conflictingRes->has_value());
  CHECK(countRows(connection, "expense") == 0);
}

TEST_CASE("ExpenseStore - abandoning a stored request reports the entry and writes nothing")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  REQUIRE(ledger.create(draft(), kToday).has_value());
  auto const before = dump(connection);

  auto const res = ledger.abandon(requestId(1), kToday);
  REQUIRE(res.has_value());
  REQUIRE(res->has_value());
  CHECK((*res)->requestId == requestId(1));

  auto const foreignRes = ledger.abandon(requestId(1), kToday, nest::test::kOtherActor);
  REQUIRE_FALSE(foreignRes.has_value());
  CHECK(foreignRes.error().code == Error::Code::RequestIdConflict);

  auto const conflictingRes = nest::ExpenseStore{connection}.findConflicting(requestId(1));
  REQUIRE(conflictingRes.has_value());
  REQUIRE(conflictingRes->has_value());
  CHECK((*conflictingRes)->createdBy == nest::test::kActor);
  CHECK(countRows(connection, "abandoned_request") == 0);
  CHECK(dump(connection) == before);
}

TEST_CASE("ExpenseStore - an old epoch settles nothing, whatever is stored")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  REQUIRE(ledger.create(draft(1), kToday).has_value());
  REQUIRE(ledger.abandon(requestId(2), kToday).has_value());
  auto store = nest::ExpenseStore{connection};
  auto old = ledger.writer(kToday);
  old.epoch = requestId(77);

  for (auto const id : {1, 2, 3})
  {
    auto const abandonRes = store.abandon(requestId(id), old);
    REQUIRE_FALSE(abandonRes.has_value());
    CHECK(abandonRes.error().code == Error::Code::LedgerRestored);
  }

  CHECK(countRows(connection, "abandoned_request") == 1);
}

TEST_CASE("ExpenseStore - a failure on the abandon audit insert leaves the request open")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  nest::test::failAuditInserts(connection);
  CHECK(codeOf(ledger.abandon(requestId(1), kToday)) == Error::Code::Storage);
  CHECK(countRows(connection, "abandoned_request") == 0);
}

TEST_CASE("ExpenseStore - an update replaces the content and audits both states")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  REQUIRE(ledger.create(draft(), kToday).has_value());

  auto const res = ledger.update(1, change(), kToday, nest::test::kOtherActor);
  REQUIRE(res.has_value());
  CHECK(res->version == 2);
  CHECK(res->createdBy == nest::test::kActor);
  CHECK(countRows(connection,
                  "expense WHERE amount = -500 AND category_id = 2 AND merchant = 'Kiosk' AND note = 'n' AND "
                  "spent_on = '2027-01-19' AND version = 2 AND created_by = 'a@example.test' AND "
                  "updated_by = 'b@example.test' AND deleted_at IS NULL") == 1);
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'expense.update' AND actor = 'b@example.test' AND entity_id = '1' AND "
                  "before_json ->> 'amount' = 1280 AND after_json ->> 'amount' = -500 AND "
                  "before_json ->> 'version' = 1 AND after_json ->> 'version' = 2") == 1);

  // The original request is still a replay, and shows the new state.
  auto const replayRes = ledger.create(draft(), kToday);
  REQUIRE(replayRes.has_value());
  CHECK(replayRes->isReplay);
  CHECK(replayRes->expense.spentOn == "2027-01-19");
}

TEST_CASE("ExpenseStore - deleting and restoring change only the state, with one audit record each")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const january = 2027y / std::chrono::January;
  auto const store = nest::ExpenseStore{connection};
  REQUIRE(ledger.create(draft(), kToday).has_value());

  auto const removedRes = ledger.remove(1, 1, kToday);
  REQUIRE(removedRes.has_value());
  CHECK(removedRes->version == 2);
  CHECK(removedRes->optDeletedAt.has_value());
  CHECK(store.list(january, january)->rows.empty());
  REQUIRE(store.list(january, january, true)->rows.size() == 1);

  auto const restoredRes = ledger.restore(1, 2, kToday);
  REQUIRE(restoredRes.has_value());
  CHECK(restoredRes->version == 3);
  CHECK_FALSE(restoredRes->optDeletedAt.has_value());
  CHECK(restoredRes->amount == 1280);
  CHECK(store.list(january, january)->rows.size() == 1);

  CHECK(countRows(connection, "audit_log WHERE command LIKE 'expense.%'") == 3);
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'expense.delete' AND before_json ->> 'deletedAt' IS NULL AND "
                  "after_json ->> 'deletedAt' IS NOT NULL") == 1);
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'expense.restore' AND before_json ->> 'deletedAt' IS NOT NULL AND "
                  "after_json ->> 'deletedAt' IS NULL") == 1);
}

TEST_CASE("ExpenseStore - another version or the wrong state is a conflict that writes nothing")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  REQUIRE(ledger.create(draft(1), kToday).has_value());
  REQUIRE(ledger.create(draft(2), kToday).has_value());
  REQUIRE(ledger.update(1, change(1), kToday).has_value());
  REQUIRE(ledger.remove(2, 1, kToday).has_value());
  auto const before = dump(connection);

  for (auto const version : {0, 1, 3})
  {
    CHECK(codeOf(ledger.update(1, change(version), kToday)) == Error::Code::VersionConflict);
    CHECK(codeOf(ledger.remove(1, version, kToday)) == Error::Code::VersionConflict);
  }

  CHECK(codeOf(ledger.restore(1, 2, kToday)) == Error::Code::VersionConflict);
  CHECK(codeOf(ledger.update(2, change(2), kToday)) == Error::Code::VersionConflict);
  CHECK(codeOf(ledger.remove(2, 2, kToday)) == Error::Code::VersionConflict);
  CHECK(codeOf(ledger.update(99, change(), kToday)) == Error::Code::NotFound);
  CHECK(codeOf(ledger.remove(99, 1, kToday)) == Error::Code::NotFound);
  CHECK(codeOf(ledger.restore(99, 1, kToday)) == Error::Code::NotFound);
  CHECK(dump(connection) == before);
  CHECK((*nest::ExpenseStore{connection}.find(1))->version == 2);
}

TEST_CASE("ExpenseStore - an old epoch changes nothing even when the version matches")
{
  auto ledger = LedgerFixture{kDecember};
  REQUIRE(ledger.create(draft(), kToday).has_value());
  auto const before = dump(ledger.connection());
  auto store = nest::ExpenseStore{ledger.connection()};
  auto old = ledger.writer(kToday);
  old.epoch = requestId(77);

  CHECK(codeOf(store.update(1, change(), old, std::nullopt)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.setDeleted(1, 1, true, old)) == Error::Code::LedgerRestored);
  CHECK(codeOf(store.setDeleted(1, 1, false, old)) == Error::Code::LedgerRestored);

  CHECK(dump(ledger.connection()) == before);
}

TEST_CASE("ExpenseStore - an update obeys the dates and categories of a new entry")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  REQUIRE(ledger.create(draft(), kToday).has_value());
  auto const before = dump(connection);
  auto variants = std::vector<nest::ExpenseUpdate>(3, change());
  variants[0].categoryId = 99;
  variants[1].spentOn = 2026y / std::chrono::November / 30d;
  variants[2].spentOn = 2027y / std::chrono::February / 1d;

  for (auto const& variant : variants)
  {
    auto const res = ledger.update(1, variant, kToday);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == Error::Code::InvalidInput);
  }

  CHECK(dump(connection) == before);
}

TEST_CASE("ExpenseStore - a failure on the audit insert rolls back a change")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  REQUIRE(ledger.create(draft(), kToday).has_value());
  auto const before = dump(connection);
  nest::test::failAuditInserts(connection);
  CHECK_FALSE(ledger.update(1, change(), kToday).has_value());
  CHECK_FALSE(ledger.remove(1, 1, kToday).has_value());
  CHECK(dump(connection) == before);

  connection.exec("DROP TRIGGER fail_audit");
  REQUIRE(ledger.remove(1, 1, kToday).has_value());
  auto const deleted = dump(connection);
  nest::test::failAuditInserts(connection);
  CHECK_FALSE(ledger.restore(1, 2, kToday).has_value());
  CHECK(dump(connection) == deleted);
}

TEST_CASE("ExpenseStore - nothing changes while the ledger has not started")
{
  auto ledger = LedgerFixture{kDecember};
  REQUIRE(ledger.create(draft(1), kToday).has_value());
  REQUIRE(ledger.create(draft(2), kToday).has_value());
  REQUIRE(ledger.remove(2, 1, kToday).has_value());
  auto const before = dump(ledger.connection());

  // Only a clock set back can put an existing entry before the start.
  auto const early = 2026y / std::chrono::November / 30d;
  CHECK(codeOf(ledger.update(1, change(), early)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(ledger.remove(99, 1, early)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(ledger.restore(2, 2, early)) == Error::Code::LedgerNotStarted);

  CHECK(dump(ledger.connection()) == before);
}
