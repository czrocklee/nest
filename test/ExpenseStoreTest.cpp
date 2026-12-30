// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/ExpenseStore.h>

#include "LedgerFixture.h"
#include "TestSupport.h"
#include <nest/Currency.h>
#include <nest/Error.h>

#include <SQLiteCpp/Database.h>
#include <catch2/catch_test_macros.hpp>

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <format>
#include <functional>
#include <iterator>
#include <optional>
#include <string>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using nest::Currency;
using nest::Error;
using nest::ExpenseDraft;
using nest::test::codeOf;
using nest::test::countRows;
using nest::test::LedgerFixture;
using nest::test::requestId;
using nest::test::requireValue;

namespace
{
  constexpr auto kBeforeStart = 2026y / std::chrono::November / 30d;
  constexpr auto kDecember = 2026y / std::chrono::December;
  constexpr auto kNewYearsEve = kDecember / 31d;
  constexpr auto kJanuary = 2027y / std::chrono::January;
  constexpr auto kYesterday = kJanuary / 30d;
  constexpr auto kToday = kJanuary / 31d;
  constexpr auto kTomorrow = 2027y / std::chrono::February / 1d;
  constexpr std::int64_t kUnknownCategory = 99;
  constexpr std::int64_t kForeignLimit = 50'000'000;

  ExpenseDraft draft(std::int32_t const id = 1)
  {
    constexpr std::int64_t kPurchase = 1280;
    return ExpenseDraft{
      .requestId = requestId(id),
      .amount = kPurchase,
      .categoryId = 1,
      .optMerchant = "Summit",
      .note = "",
      .spentOn = kToday,
    };
  }

  nest::ExpenseUpdate change(std::int64_t const version = 1)
  {
    constexpr std::int64_t kRefund = -500;
    constexpr auto kRefundDate = kJanuary / 19d;
    return nest::ExpenseUpdate{
      .version = version,
      .amount = kRefund,
      .categoryId = 2,
      .optMerchant = "Kiosk",
      .note = "n",
      .spentOn = kRefundDate,
    };
  }

  std::string addEvent(SQLite::Database& connection, std::int32_t const n)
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

  // Edited, soft-deleted, its category renamed; even a clock rollback cannot invalidate a replay.
  connection.exec("UPDATE expense SET spent_on = '2027-01-19', version = 3, deleted_at = '2027-02-01T00:00:00Z'");
  connection.exec("UPDATE category SET name = 'x', version = 2 WHERE id = 1");
  auto const before = dump(connection);

  for (auto const today : {kBeforeStart, kYesterday, kToday, kTomorrow, 2027y / std::chrono::May / 9d})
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

  constexpr std::size_t kVariantCount = 6;
  constexpr std::int64_t kRefund = -1280;
  constexpr std::int32_t kEventId = 77;
  auto variants = std::vector<ExpenseDraft>(kVariantCount, draft());
  variants[0].amount = kRefund;
  variants[1].categoryId = 2;
  variants[2].optMerchant.reset();
  variants[3].note = "x";
  variants[4].spentOn = kYesterday;
  variants.back().optEventId = requestId(kEventId);

  for (auto const& variant : variants)
  {
    CHECK(codeOf(ledger.create(variant, kToday)) == Error::Code::RequestIdConflict);
  }

  CHECK(codeOf(ledger.create(draft(), kToday, nest::test::kOtherActor)) == Error::Code::RequestIdConflict);
  CHECK(dump(ledger.connection()) == before);
}

TEST_CASE("ExpenseStore - the request hash is the canonical form v1, computed independently")
{
  // Expected values come from Python's hashlib over the format in design §7.3.
  auto const cases = std::vector<std::pair<ExpenseDraft, std::string>>{
    {
      ExpenseDraft{
        .requestId = requestId(1),
        .amount = 1280,
        .categoryId = 1,
        .spentOn = 2027y / std::chrono::January / 31d,
      },
      "af5abd9328fb530f469c0dd2780ad24dc0bb1d4a8c0264e287d4e4e500ac9dec",
    },
    {
      ExpenseDraft{
        .requestId = requestId(2),
        .amount = 480,
        .categoryId = 1,
        .optMerchant = "7-11",
        .spentOn = 2027y / std::chrono::January / 31d,
      },
      "bfc403a3538442f473f10d6f46c51a54aa4fc33a8a37d5c7ef796f8aaedd474f",
    },
    {
      ExpenseDraft{
        .requestId = requestId(3),
        .amount = 2300,
        .categoryId = 5,
        .optMerchant = "Market \"河畔\"",
        .note = "牛奶 \\ 🥛",
        .spentOn = 2026y / std::chrono::December / 1d,
      },
      "25d860317f76bc3aeb974775281adfce901571b01acce372c1ae4de381d2c9b1",
    },
    {
      ExpenseDraft{
        .requestId = requestId(4),
        .amount = -10000,
        .categoryId = 3,
        .note = "退款",
        .spentOn = 2027y / std::chrono::January / 2d,
      },
      "e2cd55877a953913309bc4474ae2c32b5330e9e14db97e5b3889911065fdbd08",
    },
    {
      ExpenseDraft{
        .requestId = requestId(5),
        .amount = 8650,
        .currency = nest::Currency::Cny,
        .categoryId = 3,
        .spentOn = 2027y / std::chrono::January / 2d,
      },
      "67e9e0f7f85147aca2547a54b1306094dbffb8ee6ea7f94d9c108fb4592542f6",
    },
  };
  auto ledger = LedgerFixture{kDecember};

  for (auto const& [entry, hash] : cases)
  {
    REQUIRE(ledger.create(entry, kToday, nest::test::kActor, nest::ExchangeRate{.micro = 1, .date = entry.spentOn})
              .has_value());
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
  auto const createdRes = ledger.create(payment, kToday);
  REQUIRE(createdRes.has_value());
  CHECK(createdRes->expense.optEventId == first);
  // Canonical v1 with both optional suffixes: billId, then "eventId" and the UUID (§7.3).
  CHECK(connection.execAndGet("SELECT request_hash FROM expense").getString() ==
        "f4cd50653b52ec4ba972c6bf253945b7d05f213d4c05c12175237374982a0dac");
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
                  std::format("audit_log WHERE command = 'expense.update' AND before_json ->> 'eventId' = '{}' "
                              "AND after_json ->> 'eventId' = '{}'",
                              first,
                              second)) == 1);
  connection.exec("UPDATE life_event SET deleted_at = 'x' WHERE id = '" + first + "'");
  auto const before = dump(connection);
  auto const replayRes = ledger.create(payment, kToday);
  REQUIRE(replayRes.has_value());
  CHECK(replayRes->isReplay);
  CHECK(replayRes->expense.optEventId == second);
  CHECK(dump(connection) == before);

  auto const clearedRes = ledger.update(1, change(2), kToday);
  REQUIRE(clearedRes.has_value());
  CHECK_FALSE(clearedRes->optEventId.has_value());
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
    auto const assignment = nest::EventAssignment{.eventId = id, .expenses = {{.id = 1, .version = 1}}};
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
  constexpr std::int64_t kYuanMinorUnits = 8650;
  auto yuan = draft();
  yuan.amount = kYuanMinorUnits;
  yuan.currency = nest::Currency::Cny;

  // Without a rate nothing is stored, but an ID that is taken or a date that is
  // refused is said all the same.
  auto const before = dump(connection);
  CHECK(codeOf(ledger.create(yuan, kToday)) == Error::Code::Unavailable);
  auto late = yuan;
  late.spentOn = kTomorrow;
  CHECK(codeOf(ledger.create(late, kToday)) == Error::Code::InvalidInput);
  auto huge = yuan;
  huge.amount = kForeignLimit;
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
    auto const conversion = requireValue(replayRes->expense.optConversion, "Missing yuan conversion on replay");
    CHECK(conversion.originalAmount == 8650);
    CHECK(conversion.rate.micro == 24'091'000);
    CHECK(conversion.rate.date == rate.date);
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
  auto const recent = nest::ExchangeRate{.micro = 20'000'000, .date = kYesterday};
  auto yuan = draft();
  yuan.amount = 1000;
  yuan.currency = nest::Currency::Cny;
  REQUIRE(ledger.create(yuan, kToday, nest::test::kActor, old).has_value());

  auto update = nest::ExpenseUpdate{
    .version = 1,
    .amount = 1000,
    .currency = nest::Currency::Cny,
    .categoryId = 2,
    .note = "n",
    .spentOn = kToday,
  };
  auto const needsRate = [&] { return nest::ExpenseStore{ledger.connection()}.needsRate(1, update).value(); };
  auto const updated = [&](std::optional<nest::ExchangeRate> const& optRate)
  {
    auto res = ledger.update(1, update, kToday, nest::test::kActor, optRate);

    if (res)
    {
      update.version = res->version;
    }

    return res;
  };
  CHECK(updated(recent).value().amount == 240);
  CHECK_FALSE(needsRate());
  auto const unchangedRes = updated(std::nullopt);
  REQUIRE(unchangedRes.has_value());
  auto const conversion = requireValue(unchangedRes->optConversion, "Missing conversion after unchanged payment");
  CHECK(conversion.rate.micro == 24'000'000);

  constexpr std::int64_t kRevisedAmount = 2000;
  update.amount = kRevisedAmount;
  CHECK(needsRate());
  CHECK(updated(recent).value().amount == 400);
  update.spentOn = kYesterday;
  CHECK(needsRate());
  CHECK(updated(old).value().amount == 480);

  constexpr std::int64_t kFinalAmount = 3000;
  update.amount = kFinalAmount;
  CHECK(codeOf(updated(std::nullopt)) == Error::Code::Unavailable);

  update.currency = nest::Currency::Jpy;
  auto const yenRes = updated(recent);
  REQUIRE(yenRes.has_value());
  CHECK(yenRes->amount == 3000);
  CHECK(countRows(ledger.connection(),
                  "expense WHERE amount = 3000 AND currency = 'JPY' AND original_amount IS NULL AND "
                  "rate_micro IS NULL AND rate_date IS NULL") == 1);

  update.currency = nest::Currency::Cny;
  CHECK(needsRate());
  CHECK(updated(recent).value().amount == 600);
}

TEST_CASE("ExpenseStore - switching foreign currency alone needs a new rate and replay returns the new price")
{
  auto ledger = LedgerFixture{kDecember, Currency::Eur};
  auto& connection = ledger.connection();
  auto const writer = ledger.writer(kToday);
  auto store = nest::ExpenseStore{connection};
  auto yen = draft();
  yen.amount = -1000;
  auto const createdRes = store.create(yen, writer, nest::ExchangeRate{.micro = 6500, .date = kToday});
  REQUIRE(createdRes.has_value());
  CHECK(createdRes->expense.currency == Currency::Jpy);
  CHECK(createdRes->expense.amount == -650);

  auto pounds = yen;
  pounds.currency = Currency::Gbp;
  CHECK(codeOf(store.create(pounds, writer, std::nullopt)) == Error::Code::RequestIdConflict);
  auto update = nest::ExpenseUpdate{
    .version = 1,
    .amount = -1000,
    .currency = Currency::Gbp,
    .categoryId = 1,
    .optMerchant = "Summit",
    .spentOn = kToday,
  };
  CHECK(store.needsRate(1, update) == true);
  CHECK(codeOf(store.update(1, update, writer, std::nullopt)) == Error::Code::Unavailable);
  auto const changedRes = store.update(1, update, writer, nest::ExchangeRate{.micro = 1'150'000, .date = kToday});
  REQUIRE(changedRes.has_value());
  CHECK(changedRes->currency == Currency::Gbp);
  CHECK(changedRes->amount == -1150);
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'expense.update' AND before_json ->> 'currency' = 'JPY' "
                  "AND before_json ->> 'amount' = -650 AND after_json ->> 'currency' = 'GBP' "
                  "AND after_json ->> 'amount' = -1150") == 1);

  auto const replayRes = store.create(yen, writer, std::nullopt);
  REQUIRE(replayRes.has_value());
  CHECK(replayRes->isReplay);
  CHECK(replayRes->expense.currency == Currency::Gbp);
  CHECK(replayRes->expense.amount == -1150);
  auto const conversion = requireValue(replayRes->expense.optConversion, "Missing pound conversion on replay");
  CHECK(conversion.originalAmount == -1000);
  CHECK(conversion.rate.micro == 1'150'000);

  update.version = 2;
  CHECK(store.needsRate(1, update) == false);
  update.currency = Currency::Eur;
  auto const localRes = store.update(1, update, writer, std::nullopt);
  REQUIRE(localRes.has_value());
  CHECK(localRes->amount == -1000);
  CHECK_FALSE(localRes->optConversion.has_value());
  auto const listedRes = store.list(writer.currentMonth(), writer.currentMonth());
  REQUIRE(listedRes.has_value());
  REQUIRE(listedRes->rows.size() == 1);
  CHECK(listedRes->rows.front().currency == Currency::Eur);
  CHECK_FALSE(listedRes->rows.front().optConversion.has_value());
}

TEST_CASE("ExpenseStore - input and converted amount limits apply independently in base minor units")
{
  auto ledger = LedgerFixture{kDecember, Currency::Eur};
  auto const writer = ledger.writer(kToday);
  auto store = nest::ExpenseStore{ledger.connection()};
  auto entry = draft();
  auto const rate = nest::ExchangeRate{.micro = 200'000, .date = kToday};
  constexpr std::int64_t kBaseLimit = 10'000'000;
  entry.currency = Currency::Eur;
  entry.amount = kBaseLimit + 1;
  CHECK(codeOf(store.create(entry, writer, std::nullopt)) == Error::Code::InvalidInput);
  entry.currency = Currency::Jpy;
  CHECK(codeOf(store.create(entry, writer, nest::ExchangeRate{.micro = 6500, .date = kToday})) ==
        Error::Code::InvalidInput);
  entry.currency = Currency::Cny;
  entry.amount = -kForeignLimit - 1;
  CHECK(codeOf(store.create(entry, writer, rate)) == Error::Code::InvalidInput);
  entry.amount = -kForeignLimit;
  CHECK(codeOf(store.create(entry, writer, nest::ExchangeRate{.micro = 200'001, .date = kToday})) ==
        Error::Code::InvalidInput);
  auto const createdRes = store.create(entry, writer, rate);
  REQUIRE(createdRes.has_value());
  CHECK(createdRes->expense.amount == -10'000'000);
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
  auto const paidRes = store.create(payment, writer, std::nullopt);
  REQUIRE(paidRes.has_value());
  CHECK(paidRes->expense.currency == Currency::Eur);
  CHECK(paidRes->expense.amount == 1280);
  CHECK_FALSE(paidRes->expense.optConversion.has_value());
}

TEST_CASE("ExpenseStore - a payment must be the bill as it stands, in a month that is not skipped")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  connection.exec("INSERT INTO bill (category_id, merchant, amount) VALUES (1, 'Summit', 1280)");
  auto payment = draft();
  payment.optBillId = 1;
  auto otherCategory = payment;
  otherCategory.categoryId = 2;
  auto otherMerchant = payment;
  otherMerchant.optMerchant = "Kiosk";
  auto otherAmount = payment;
  ++otherAmount.amount;
  auto const before = dump(connection);

  for (auto const& changed : {otherCategory, otherMerchant, otherAmount})
  {
    CHECK(codeOf(ledger.create(changed, kToday)) == Error::Code::BillNotDue);
  }

  connection.exec("UPDATE bill SET skipped_month = '2027-01'");
  CHECK(codeOf(ledger.create(payment, kToday)) == Error::Code::BillNotDue);
  CHECK(dump(connection) == before);

  // Skipping one month leaves the bill due in the next.
  payment.spentOn = kTomorrow;
  CHECK(ledger.create(payment, kTomorrow).has_value());
}

TEST_CASE("ExpenseStore - invalid quotes never reach conversion or the audit log")
{
  auto ledger = LedgerFixture{kDecember};
  auto yuan = draft();
  yuan.currency = Currency::Cny;
  yuan.spentOn = kTomorrow;
  auto const before = dump(ledger.connection());
  constexpr auto kTooOld = kJanuary / 24d;
  constexpr auto kFuture = 2027y / std::chrono::February / 2d;
  constexpr auto kInvalidDate = kJanuary / 32d;
  constexpr std::int64_t kAboveLimit = 1'000'000'001;

  for (auto const rate : {
         nest::ExchangeRate{.micro = 0, .date = kToday},
         nest::ExchangeRate{.micro = kAboveLimit, .date = kToday},
         nest::ExchangeRate{.micro = 1, .date = kInvalidDate},
         nest::ExchangeRate{.micro = 1, .date = kFuture},
         nest::ExchangeRate{.micro = 1, .date = kTooOld},
       })
  {
    CHECK(codeOf(ledger.create(yuan, kTomorrow, nest::test::kActor, rate)) == Error::Code::Unavailable);
    CHECK(dump(ledger.connection()) == before);
  }
}

TEST_CASE("ExpenseStore - only a new conversion consumes a failed rate lookup")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto store = nest::ExpenseStore{connection};
  auto const writer = ledger.writer(kToday);
  auto yuan = draft();
  yuan.currency = Currency::Cny;
  auto const failed = nest::makeError(Error::Code::Storage, "invalid stored quote");
  auto const before = dump(connection);
  CHECK(codeOf(store.create(yuan, writer, failed)) == Error::Code::Storage);
  CHECK(dump(connection) == before);
  auto const quote = nest::ExchangeRate{.micro = 24'000'000, .date = kToday};
  REQUIRE(store.create(yuan, writer, quote).has_value());
  auto const recorded = dump(connection);
  CHECK(store.create(yuan, writer, failed).value().isReplay);
  CHECK(codeOf(store.create(yuan, ledger.staleWriter(kToday), failed)) == Error::Code::LedgerRestored);
  auto update =
    nest::ExpenseUpdate{.version = 2, .amount = 1, .currency = Currency::Cny, .categoryId = 1, .spentOn = kToday};
  CHECK(codeOf(store.update(1, update, writer, failed)) == Error::Code::VersionConflict);
  update.version = 1;
  CHECK(codeOf(store.update(1, update, writer, failed)) == Error::Code::Storage);
  CHECK(dump(connection) == recorded);

  // Distinguish keeping the stored amount from recalculating it on a note-only edit.
  REQUIRE(connection.exec("UPDATE expense SET amount = 99") == 1);
  update.amount = yuan.amount;
  update.optMerchant = yuan.optMerchant;
  update.note = "receipt";
  CHECK(store.update(1, update, writer, failed).value().amount == 99);
  CHECK(countRows(connection, "audit_log WHERE command = 'expense.update' AND after_json ->> 'amount' = 99") == 1);
}

TEST_CASE("ExpenseStore - an invalid stored currency or rate date is a storage error")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto yuan = draft();
  yuan.currency = Currency::Cny;
  auto const rate = nest::ExchangeRate{.micro = 24'000'000, .date = kToday};
  REQUIRE(ledger.create(yuan, kToday, nest::test::kActor, rate).has_value());
  auto const store = nest::ExpenseStore{connection};

  SECTION("a date matching the schema pattern can still be impossible")
  {
    REQUIRE(connection.exec("UPDATE expense SET rate_date = '2027-01-32'") == 1);
    CHECK(codeOf(store.findRate({Currency::Cny, Currency::Jpy}, kTomorrow)) == Error::Code::Storage);
  }

  SECTION("an older valid quote does not hide a rate dated after its payment")
  {
    REQUIRE(connection.exec("UPDATE expense SET rate_date = '2027-02-01'") == 1);
    auto other = yuan;
    other.requestId = requestId(2);
    REQUIRE(ledger.create(other, kToday, nest::test::kActor, rate).has_value());

    auto const rateRes = store.findRate({.from = Currency::Cny, .to = Currency::Jpy}, kTomorrow);
    REQUIRE_FALSE(rateRes.has_value());
    CHECK(rateRes.error().code == Error::Code::Storage);
    CHECK(rateRes.error().message.contains("expense 1:"));
  }

  SECTION("a rate above the conversion limit")
  {
    connection.exec("PRAGMA ignore_check_constraints = ON");
    REQUIRE(connection.exec("UPDATE expense SET rate_micro = 9223372036854775807") == 1);
    connection.exec("PRAGMA ignore_check_constraints = OFF");
    CHECK(codeOf(store.findRate({Currency::Cny, Currency::Jpy}, kToday)) == Error::Code::Storage);
  }

  SECTION("a currency outside the schema's set")
  {
    connection.exec("PRAGMA ignore_check_constraints = ON");
    REQUIRE(connection.exec("UPDATE expense SET currency = 'XYZ'") == 1);
    connection.exec("PRAGMA ignore_check_constraints = OFF");
  }

  auto const before = dump(connection);
  CHECK(codeOf(store.find(1)) == Error::Code::Storage);
  CHECK(codeOf(store.list(kJanuary, kJanuary)) == Error::Code::Storage);
  CHECK(codeOf(store.search({"Summit"}, kJanuary)) == Error::Code::Storage);
  CHECK(codeOf(ledger.create(yuan, kToday)) == Error::Code::Storage);
  CHECK(dump(connection) == before);
}

TEST_CASE("ExpenseStore - the selected fallback must reproduce the original payment")
{
  auto ledger = LedgerFixture{kDecember, Currency::Usd};
  auto& connection = ledger.connection();
  auto const store = nest::ExpenseStore{connection};
  constexpr auto kPair = nest::CurrencyPair{.from = Currency::Eur, .to = Currency::Usd};
  constexpr std::int64_t kRefund = -202;
  auto euros = draft();
  euros.currency = Currency::Eur;
  euros.amount = kRefund;
  auto const older = nest::ExchangeRate{.micro = 1'000'000, .date = kYesterday};
  auto const latest = nest::ExchangeRate{.micro = 1'250'000, .date = kToday};
  REQUIRE(ledger.create(euros, kToday, nest::test::kActor, older).has_value());
  euros.requestId = requestId(2);
  REQUIRE(ledger.create(euros, kToday, nest::test::kActor, latest).value().expense.amount == -253);
  auto const selected = requireValue(store.findRate(kPair, kToday).value(), "Missing stored euro rate");
  REQUIRE(selected.micro == latest.micro);

  SECTION("an inconsistent rate passes the schema checks but cannot be used or skipped")
  {
    REQUIRE(connection.exec("UPDATE expense SET rate_micro = 12500000 WHERE id = 2") == 1);
  }

  SECTION("an inconsistent converted amount")
  {
    REQUIRE(connection.exec("UPDATE expense SET amount = -252 WHERE id = 2") == 1);
  }

  SECTION("the original amount cannot safely be converted")
  {
    connection.exec("PRAGMA ignore_check_constraints = ON");
    REQUIRE(connection.exec("UPDATE expense SET original_amount = -9223372036854775808 WHERE id = 2") == 1);
  }

  SECTION("a matching conversion still exceeds the original amount limit")
  {
    connection.exec("PRAGMA ignore_check_constraints = ON");
    REQUIRE(connection.exec(
              "UPDATE expense SET original_amount = -50000001, rate_micro = 1, amount = -50 WHERE id = 2") == 1);
  }

  SECTION("a matching conversion still exceeds the base amount limit")
  {
    connection.exec("PRAGMA ignore_check_constraints = ON");
    REQUIRE(
      connection.exec(
        "UPDATE expense SET original_amount = -10000001, rate_micro = 1000000, amount = -10000001 WHERE id = 2") == 1);
  }

  auto const res = store.findRate(kPair, kToday);
  REQUIRE_FALSE(res.has_value());
  CHECK(res.error().code == Error::Code::Storage);
  CHECK(res.error().message.contains("expense 2:"));
}

TEST_CASE("ExpenseStore - the latest rate for the same currency pair will do for a week")
{
  auto ledger = LedgerFixture{kDecember};
  auto const store = nest::ExpenseStore{ledger.connection()};
  CHECK_FALSE(store.findRate({Currency::Cny, Currency::Jpy}, kToday).value().has_value());

  using Payment = std::pair<std::int32_t, std::chrono::day>;

  // The later payment used the older quote.
  for (auto const& [quoteDay, paymentDay] : {Payment{22, 24d}, Payment{20, 25d}})
  {
    auto yuan = draft(quoteDay);
    yuan.currency = nest::Currency::Cny;
    yuan.spentOn = kJanuary / paymentDay;
    auto const rate = nest::ExchangeRate{.micro = quoteDay, .date = kJanuary / quoteDay};
    REQUIRE(ledger.create(yuan, kToday, nest::test::kActor, rate).has_value());
  }

  constexpr std::int32_t kDollarDay = 23;
  auto dollars = draft(kDollarDay);
  dollars.currency = Currency::Usd;
  constexpr auto kDollarRate = nest::ExchangeRate{.micro = kDollarDay, .date = kJanuary / kDollarDay};
  dollars.spentOn = kDollarRate.date;
  REQUIRE(ledger.create(dollars, kToday, nest::test::kActor, kDollarRate).has_value());

  auto const microOn = [&](
                         std::int32_t const day, Currency const from = Currency::Cny, Currency const to = Currency::Jpy)
  {
    auto const res = store.findRate({.from = from, .to = to}, 2027y / std::chrono::January / day);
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
  constexpr std::int32_t kAbandonedId = 9;
  connection.exec("INSERT INTO abandoned_request VALUES ('" + requestId(kAbandonedId) + "', 'a@example.test', 'x')");
  auto const before = dump(connection);

  auto unknown = draft();
  unknown.categoryId = kUnknownCategory;
  CHECK(codeOf(ledger.create(unknown, kToday)) == Error::Code::InvalidInput);

  auto tooEarly = draft();
  tooEarly.spentOn = kBeforeStart;
  CHECK(codeOf(ledger.create(tooEarly, kToday)) == Error::Code::InvalidInput);

  auto tomorrow = draft();
  tomorrow.spentOn = kTomorrow;
  CHECK(codeOf(ledger.create(tomorrow, kToday)) == Error::Code::InvalidInput);

  CHECK(codeOf(ledger.create(draft(kAbandonedId), kToday)) == Error::Code::RequestAbandoned);
  CHECK(codeOf(ledger.create(draft(kAbandonedId), kToday, nest::test::kOtherActor)) == Error::Code::RequestIdConflict);

  CHECK(dump(connection) == before);

  auto firstDay = draft();
  firstDay.spentOn = kDecember / 1d;
  CHECK(ledger.create(firstDay, kToday).has_value());
}

TEST_CASE("ExpenseStore - a ledger that is absent or not started refuses entries")
{
  constexpr auto kNextMonth = 2027y / std::chrono::February;
  auto ledger = LedgerFixture{kNextMonth};
  CHECK(codeOf(ledger.create(draft(), kToday)) == Error::Code::LedgerNotStarted);

  ledger.connection().exec("DELETE FROM ledger");
  CHECK(codeOf(ledger.create(draft(), kToday)) == Error::Code::LedgerNotInitialized);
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
  constexpr std::int64_t kFirstOnNewYearsDay = 200;
  constexpr std::int64_t kTodayAmount = 300;
  constexpr std::int64_t kSecondOnNewYearsDay = 400;
  constexpr std::int64_t kDeletedAmount = 500;
  ledger.spend(100, kNewYearsEve);
  ledger.spend(kFirstOnNewYearsDay, kJanuary / 1d);
  ledger.spend(kTodayAmount, kToday);
  ledger.spend(kSecondOnNewYearsDay, kJanuary / 1d);
  ledger.spend(kDeletedAmount, kToday);
  ledger.connection().exec("UPDATE expense SET deleted_at = 'x' WHERE amount = 500");

  auto const store = nest::ExpenseStore{ledger.connection()};
  auto const res = store.list(kJanuary, kJanuary);
  REQUIRE(res.has_value());
  CHECK(res->optEpoch == ledger.epoch());
  REQUIRE(res->rows.size() == 3);
  CHECK(res->rows[0].amount == 300);
  CHECK(res->rows[1].amount == 400);
  CHECK(res->rows[2].amount == 200);

  for (auto const month : {2026y / std::chrono::November, 2027y / std::chrono::February})
  {
    CHECK(codeOf(store.list(month, kJanuary)) == Error::Code::InvalidInput);
  }
}

TEST_CASE("ExpenseStore - one event assignment spans months and audits the resulting versions once")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const id = addEvent(connection, 91);
  auto store = nest::ExpenseStore{connection};
  constexpr std::int64_t kAmountBeforeEdit = 200;
  constexpr std::int64_t kUnassignedAmount = 300;
  ledger.spend(100, kNewYearsEve);
  ledger.spend(kAmountBeforeEdit, kToday);
  ledger.spend(kUnassignedAmount, kToday);
  REQUIRE(ledger.update(2, change(), kToday).has_value());
  auto const writer = ledger.writer(kToday, nest::test::kOtherActor);
  auto const assignment =
    nest::EventAssignment{.eventId = id, .expenses = {{.id = 1, .version = 1}, {.id = 2, .version = 2}}};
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

  auto const entriesRes = store.listEvent(id, writer.currentMonth());
  REQUIRE(entriesRes.has_value());
  CHECK(entriesRes->optEpoch == ledger.epoch());
  REQUIRE(entriesRes->rows.size() == 2);
  CHECK(entriesRes->rows.front().amount == -500);
  CHECK(entriesRes->rows.front().version == 3);
  CHECK(entriesRes->rows.front().optEventId == id);
  CHECK(entriesRes->rows.back().amount == 100);
  CHECK(entriesRes->rows.back().version == 2);
  REQUIRE(ledger.remove(2, 3, kToday).has_value());
  auto const liveRes = store.listEvent(id, writer.currentMonth());
  REQUIRE(liveRes.has_value());
  REQUIRE(liveRes->rows.size() == 1);
  CHECK(liveRes->rows.front().id == 1);
  auto const restoredRes = ledger.restore(2, 4, kToday);
  REQUIRE(restoredRes.has_value());
  CHECK(restoredRes->optEventId == id);
}

TEST_CASE("ExpenseStore - a conflicting row or failed audit rolls back the whole assignment")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const id = addEvent(connection, 91);
  auto store = nest::ExpenseStore{connection};
  constexpr std::int64_t kConflictingAmount = 200;
  constexpr std::int64_t kDeletedAmount = 300;
  ledger.spend(100, kToday);
  ledger.spend(kConflictingAmount, kToday);
  ledger.spend(kDeletedAmount, kToday);
  REQUIRE(ledger.remove(3, 1, kToday).has_value());
  auto assigned = draft();
  constexpr std::int32_t kOtherEventId = 92;
  assigned.optEventId = addEvent(connection, kOtherEventId);
  REQUIRE(ledger.create(assigned, kToday).has_value());
  auto const writer = ledger.writer(kToday);
  auto const before = dump(connection);
  auto assignment =
    nest::EventAssignment{.eventId = id, .expenses = {{.id = 1, .version = 1}, {.id = 2, .version = 1}}};
  CHECK(codeOf(store.assignEvent(assignment, ledger.staleWriter(kToday))) == Error::Code::LedgerRestored);

  for (auto const row : std::vector<nest::ExpenseVersion>{
         {.id = 2, .version = 2},
         {.id = 3, .version = 2},
         {.id = 4, .version = 1},
         {.id = 99, .version = 1},
       })
  {
    assignment.expenses.back() = row;
    CHECK(codeOf(store.assignEvent(assignment, writer)) == Error::Code::VersionConflict);
    CHECK(dump(connection) == before);
  }

  assignment.expenses.back() = {.id = 2, .version = 1};
  nest::test::failAuditInserts(connection);
  CHECK(codeOf(store.assignEvent(assignment, writer)) == Error::Code::Storage);
  CHECK(dump(connection) == before);
}

TEST_CASE("ExpenseStore - search finds the entries that have every word, whatever month they are of")
{
  auto ledger = LedgerFixture{kDecember};
  std::int32_t id = 0;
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
  constexpr std::int64_t kCardPayment = 200;
  constexpr std::int64_t kJuice = 300;
  constexpr std::int64_t kRefund = -40;
  constexpr std::int64_t kDeletedAmount = 500;
  spend(100, "Summit", "", kNewYearsEve);
  spend(kCardPayment, "7-Eleven", "summit card", kToday);
  spend(kJuice, std::nullopt, "100% juice", kToday);
  spend(kRefund, "SUMMIT", "", kToday);
  spend(kDeletedAmount, "Summit", "gone", kToday);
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
  constexpr std::size_t kOlderFirst = 2;
  constexpr std::size_t kPageSize = 100;
  constexpr std::size_t kRows = 105;

  for (std::size_t i = 0; i < kRows; ++i)
  {
    auto const isRecent = i >= kOlderFirst && i < kOlderFirst + kPageSize;
    ledger.spend(1, isRecent ? kToday : kDecember / 1d);
  }

  auto const january = kToday.year() / kToday.month();
  auto const word = ledger.connection().execAndGet("SELECT name FROM category WHERE id = 1").getString();
  auto const res = nest::ExpenseStore{ledger.connection()}.search({word}, january);
  REQUIRE(res.has_value());
  REQUIRE(res->expenses.size() == 100);
  CHECK(res->expenses.front().id == 102);
  CHECK(res->expenses.back().id == 3);
  CHECK(res->expenses.back().spentOn == "2027-01-31");
  CHECK(res->count == 105);
  CHECK(res->amount == 105);

  CHECK(codeOf(nest::ExpenseStore{ledger.connection()}.search({word}, 2026y / std::chrono::November)) ==
        Error::Code::LedgerNotStarted);
}

TEST_CASE("ExpenseStore - search totals must fit exact JSON integers")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const store = nest::ExpenseStore{connection};
  ledger.spend(1, kToday);
  ledger.spend(1, kToday);
  connection.exec("PRAGMA ignore_check_constraints = ON");
  constexpr std::int64_t kMaxExact = 9'007'199'254'740'991;

  for (auto const limit : {kMaxExact, -kMaxExact})
  {
    auto const unit = limit > 0 ? 1 : -1;
    connection.exec(std::format("UPDATE expense SET amount = CASE id WHEN 1 THEN {} ELSE {} END", limit - unit, unit));
    CHECK(store.search({}, kJanuary).value().amount == limit);
    connection.exec("UPDATE expense SET amount = amount * 2 WHERE id = 2");
    CHECK(codeOf(store.search({}, kJanuary)) == Error::Code::Internal);
  }
}

TEST_CASE("ExpenseStore - an abandoned request can never be stored")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();

  // Abandoning again is a replay and writes nothing more.
  for (std::int32_t i = 0; i < 2; ++i)
  {
    auto const res = ledger.abandon(requestId(1), kToday);
    REQUIRE(res.has_value());
    CHECK_FALSE(res->has_value());
  }

  CHECK(countRows(connection, "abandoned_request") == 1);
  CHECK(countRows(connection,
                  "audit_log WHERE command = 'expense.abandon' AND actor = 'a@example.test' AND entity_id = '" +
                    requestId(1) + "' AND after_json ->> 'requestId' = entity_id") == 1);

  CHECK(codeOf(ledger.create(draft(), kToday)) == Error::Code::RequestAbandoned);

  CHECK(codeOf(ledger.abandon(requestId(1), kToday, nest::test::kOtherActor)) == Error::Code::RequestIdConflict);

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
  auto const stored = requireValue(*res, "Abandon did not return the stored expense");
  CHECK(stored.requestId == requestId(1));

  CHECK(codeOf(ledger.abandon(requestId(1), kToday, nest::test::kOtherActor)) == Error::Code::RequestIdConflict);

  auto const conflictingRes = nest::ExpenseStore{connection}.findConflicting(requestId(1));
  REQUIRE(conflictingRes.has_value());
  auto const conflicting = requireValue(*conflictingRes, "Missing conflicting expense");
  CHECK(conflicting.createdBy == nest::test::kActor);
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
  auto const old = ledger.staleWriter(kToday);

  for (auto const id : {1, 2, 3})
  {
    CHECK(codeOf(store.abandon(requestId(id), old)) == Error::Code::LedgerRestored);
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
}

TEST_CASE("ExpenseStore - deleting and restoring change only the state, with one audit record each")
{
  auto ledger = LedgerFixture{kDecember};
  auto& connection = ledger.connection();
  auto const store = nest::ExpenseStore{connection};
  REQUIRE(ledger.create(draft(), kToday).has_value());

  auto const removedRes = ledger.remove(1, 1, kToday);
  REQUIRE(removedRes.has_value());
  CHECK(removedRes->version == 2);
  CHECK(removedRes->optDeletedAt.has_value());
  CHECK(store.list(kJanuary, kJanuary).value().rows.empty());
  REQUIRE(store.list(kJanuary, kJanuary, true).value().rows.size() == 1);

  auto const restoredRes = ledger.restore(1, 2, kToday);
  REQUIRE(restoredRes.has_value());
  CHECK(restoredRes->version == 3);
  CHECK_FALSE(restoredRes->optDeletedAt.has_value());
  CHECK(restoredRes->amount == 1280);
  CHECK(store.list(kJanuary, kJanuary).value().rows.size() == 1);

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
}

TEST_CASE("ExpenseStore - an old epoch changes nothing even when the version matches")
{
  auto ledger = LedgerFixture{kDecember};
  REQUIRE(ledger.create(draft(), kToday).has_value());
  auto const before = dump(ledger.connection());
  auto store = nest::ExpenseStore{ledger.connection()};
  auto const old = ledger.staleWriter(kToday);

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
  variants[0].categoryId = kUnknownCategory;
  variants[1].spentOn = kBeforeStart;
  variants[2].spentOn = kTomorrow;

  for (auto const& variant : variants)
  {
    CHECK(codeOf(ledger.update(1, variant, kToday)) == Error::Code::InvalidInput);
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
  CHECK(codeOf(ledger.update(1, change(), kBeforeStart)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(ledger.remove(99, 1, kBeforeStart)) == Error::Code::LedgerNotStarted);
  CHECK(codeOf(ledger.restore(2, 2, kBeforeStart)) == Error::Code::LedgerNotStarted);

  CHECK(dump(ledger.connection()) == before);
}
