// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "../app/server/RequestBody.h"

#include "TestSupport.h"
#include <nest/Currency.h>
#include <nest/Error.h>
#include <nest/ExpenseStore.h>
#include <nest/LedgerStore.h>

#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>
#include <nlohmann/json.hpp>
#include <nlohmann/json_fwd.hpp>

#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>

using namespace std::chrono_literals;
using nest::Currency;
using nest::test::codeOf;

namespace
{
  constexpr auto kEventId = "0ed762d7-3f40-4493-9cd2-17cce16c5639";
  constexpr std::int64_t kBillId = 7;
  constexpr std::int64_t kBaseLimit = 10'000'000;
  constexpr std::int64_t kForeignLimit = 50'000'000;

  nlohmann::json validBody()
  {
    constexpr std::int64_t kAmount = 1280;
    return {
      {"requestId", "6f1d0c1e-7f0a-4c6e-9d55-0123456789ab"},
      {"amount", kAmount},
      {"categoryId", 1},
      {"spentOn", "2027-01-31"},
    };
  }

  nest::Result<nest::ExpenseDraft> parseRequest(nlohmann::json const& body)
  {
    return nest::server::parseExpenseRequest(body.dump(), Currency::Jpy);
  }

  nest::Result<nest::ExpenseUpdate> parseUpdate(nlohmann::json const& body)
  {
    return nest::server::parseExpenseUpdate(body.dump(), Currency::Jpy);
  }

  void checkRefused(std::string const& body)
  {
    INFO(body.substr(0, 200));
    CHECK(codeOf(nest::server::parseExpenseRequest(body, Currency::Jpy)) == nest::Error::Code::InvalidInput);
  }

  void checkRefused(char const* const field, nlohmann::json const& value)
  {
    auto body = validBody();
    body[field] = value;
    checkRefused(body.dump());
  }
} // namespace

TEST_CASE("parseExpenseRequest - reads and normalizes an entry")
{
  auto body = validBody();
  auto const minimalRes = parseRequest(body);
  REQUIRE(minimalRes.has_value());
  CHECK(minimalRes->amount == 1280);
  CHECK_FALSE(minimalRes->optMerchant.has_value());
  CHECK_FALSE(minimalRes->optEventId.has_value());
  CHECK(minimalRes->note.empty());
  CHECK(minimalRes->spentOn == 2027y / std::chrono::January / 31d);

  body["merchant"] = " 　７-11 　";
  body["note"] = "牛乳 🥛";
  body["currency"] = "JPY";
  body["amount"] = -kBaseLimit;
  auto const fullRes = parseRequest(body);
  REQUIRE(fullRes.has_value());
  CHECK(fullRes->optMerchant == "７-11");
  CHECK(fullRes->note == "牛乳 🥛");
  CHECK(fullRes->amount == -10'000'000);

  CHECK(fullRes->currency == Currency::Jpy);

  body["currency"] = "CNY";
  body["amount"] = kForeignLimit;
  auto const yuanRes = parseRequest(body);
  REQUIRE(yuanRes.has_value());
  CHECK(yuanRes->currency == Currency::Cny);
  CHECK(yuanRes->amount == 50'000'000);
  body["amount"] = kForeignLimit + 1;
  checkRefused(body.dump());
  body["amount"] = 1;

  for (auto const& merchant : {nlohmann::json("  "), nlohmann::json(nullptr)})
  {
    CAPTURE(merchant.dump());
    body["merchant"] = merchant;
    auto const res = parseRequest(body);
    REQUIRE(res.has_value());
    CHECK_FALSE(res->optMerchant.has_value());
  }

  // Limits count characters, not bytes.
  auto longMerchant = std::string{};

  for (std::int32_t i = 0; i < 64; ++i)
  {
    longMerchant += "店";
  }

  body["merchant"] = longMerchant;
  CHECK(parseRequest(body).has_value());
  checkRefused("merchant", longMerchant + "店");
}

TEST_CASE("parseExpenseRequest - refuses wrong types, ranges, dates and text")
{
  for (auto const& amount : {
         nlohmann::json("100"),
         nlohmann::json(1.5),
         nlohmann::json(0),
         nlohmann::json(10'000'001),
         nlohmann::json(-10'000'001),
         nlohmann::json(18'446'744'073'709'550'616ULL),
         nlohmann::json(true),
         nlohmann::json(nullptr),
       })
  {
    checkRefused("amount", amount);
  }

  for (auto const* date : {"2027-02-30", "2027-2-3", "2027-01-31T00:00:00Z", "2027-01-00", "", "+027-01-01"})
  {
    checkRefused("spentOn", date);
  }

  for (auto const* id : {"", "6F1D0C1E-7F0A-4C6E-9D55-0123456789AB", "6f1d0c1e7f0a4c6e9d550123456789ab"})
  {
    checkRefused("requestId", id);
  }

  constexpr std::int32_t kNumericMerchant = 7;
  constexpr std::size_t kNoteLimit = 200;
  checkRefused("categoryId", "1");
  checkRefused("merchant", kNumericMerchant);
  checkRefused("merchant", std::string("a\0b", 3));
  checkRefused("note", "line\nbreak");
  checkRefused("note", std::string(kNoteLimit + 1, 'x'));
  checkRefused("currency", "XXX");
  checkRefused("currency", "cny");
  checkRefused("currency", nullptr);
  checkRefused("extra", 1);
}

TEST_CASE("the same currency can be a local bill or a foreign payment, depending on the ledger")
{
  auto body = validBody();
  body["merchant"] = "Gym";
  body["billId"] = kBillId;
  auto const localRes = nest::server::parseExpenseRequest(body.dump(), Currency::Usd);
  REQUIRE(localRes.has_value());
  CHECK(localRes->currency == Currency::Usd);
  body["currency"] = "USD";
  CHECK(nest::server::parseExpenseRequest(body.dump(), Currency::Usd).has_value());
  CHECK_FALSE(nest::server::parseExpenseRequest(body.dump(), Currency::Eur).has_value());
  body.erase("billId");
  body["amount"] = kBaseLimit + 1;
  CHECK_FALSE(nest::server::parseExpenseRequest(body.dump(), Currency::Usd).has_value());
  CHECK(nest::server::parseExpenseRequest(body.dump(), Currency::Eur).has_value());
  body["currency"] = "JPY";
  CHECK_FALSE(nest::server::parseExpenseRequest(body.dump(), Currency::Eur).has_value());
}

TEST_CASE("without a matching ledger only explicit non-yen payments can exceed the base limit")
{
  auto body = validBody();
  body["amount"] = kBaseLimit + 1;
  CHECK_FALSE(nest::server::parseExpenseRequest(body.dump(), std::nullopt).has_value());
  body["currency"] = "JPY";
  CHECK_FALSE(nest::server::parseExpenseRequest(body.dump(), std::nullopt).has_value());
  body["currency"] = "USD";
  body["merchant"] = "Gym";
  body["billId"] = kBillId;
  CHECK_FALSE(nest::server::parseExpenseRequest(body.dump(), std::nullopt).has_value());
  body.erase("billId");
  body["amount"] = -kForeignLimit;
  CHECK(nest::server::parseExpenseRequest(body.dump(), std::nullopt).has_value());
  body["amount"] = -kForeignLimit - 1;
  CHECK_FALSE(nest::server::parseExpenseRequest(body.dump(), std::nullopt).has_value());
}

TEST_CASE("parseExpenseRequest - refuses malformed bodies")
{
  auto const valid = validBody().dump();

  for (auto const& body : {
         std::string{},
         std::string{"[]"},
         std::string{"null"},
         std::string{"{}"},
         valid + "x",
         valid.substr(0, valid.size() - 1),
         std::string(20'000, ' ') + valid,
         std::string(16'000, '['),
         std::string{R"({"requestId":"6f1d0c1e-7f0a-4c6e-9d55-0123456789ab","amount":1e3,)"
                     R"("categoryId":1,"spentOn":"2027-01-31"})"},
         valid + std::string(1, '\0'),
         valid + std::string("\0garbage", 8),
         valid.substr(0, valid.size() - 1) + R"(,"amount":999})",
         valid.substr(0, valid.size() - 1) + ",\"note\":\"\xC0\xAF\"}",
       })
  {
    checkRefused(body);
  }

  for (auto const* field : {"requestId", "amount", "categoryId", "spentOn"})
  {
    auto body = validBody();
    body.erase(field);
    checkRefused(body.dump());
  }
}

TEST_CASE("parseExpenseUpdate - reads the version with the same content rules")
{
  auto body = validBody();
  body.erase("requestId");
  body["version"] = 3;
  body["merchant"] = " Summit ";
  body["note"] = "x";
  auto const res = parseUpdate(body);
  REQUIRE(res.has_value());
  CHECK(res->version == 3);
  CHECK(res->amount == 1280);
  CHECK(res->categoryId == 1);
  CHECK(res->optMerchant == "Summit");
  CHECK(res->note == "x");
  CHECK(res->spentOn == 2027y / std::chrono::January / 31d);
  CHECK_FALSE(res->optEventId.has_value());

  auto const refused = [&body](char const* const field, nlohmann::json const& value)
  {
    auto changed = body;
    changed[field] = value;
    auto const refusedRes = parseUpdate(changed);
    return !refusedRes && refusedRes.error().code == nest::Error::Code::InvalidInput;
  };
  CHECK(refused("version", "3"));
  CHECK(refused("version", nullptr));
  CHECK(refused("amount", 0));
  CHECK(refused("spentOn", "2027-02-30"));
  CHECK(refused("requestId", "6f1d0c1e-7f0a-4c6e-9d55-0123456789ab"));
  body.erase("version");
  CHECK_FALSE(parseUpdate(body).has_value());
}

TEST_CASE("Expense requests accept a canonical event ID or null on creation and replacement")
{
  auto draft = validBody();
  draft["merchant"] = "Summit";
  draft["billId"] = kBillId;
  auto update = validBody();
  update.erase("requestId");
  update["version"] = 2;

  draft["eventId"] = update["eventId"] = kEventId;
  auto const draftRes = parseRequest(draft);
  REQUIRE(draftRes.has_value());
  CHECK(draftRes->optEventId == kEventId);
  CHECK(draftRes->optBillId == 7);
  auto const updateRes = parseUpdate(update);
  REQUIRE(updateRes.has_value());
  CHECK(updateRes->optEventId == kEventId);

  draft["eventId"] = update["eventId"] = nullptr;
  auto const nullDraftRes = parseRequest(draft);
  REQUIRE(nullDraftRes.has_value());
  CHECK_FALSE(nullDraftRes->optEventId.has_value());
  auto const nullUpdateRes = parseUpdate(update);
  REQUIRE(nullUpdateRes.has_value());
  CHECK_FALSE(nullUpdateRes->optEventId.has_value());

  for (auto const& bad : std::to_array<nlohmann::json>({1, "", "0ED762D7-3F40-4493-9CD2-17CCE16C5639"}))
  {
    checkRefused("eventId", bad);
    update["eventId"] = bad;
    CHECK_FALSE(parseUpdate(update).has_value());
  }
}

TEST_CASE("parseEventAssignment - one to two hundred distinct versioned entries")
{
  auto body = nlohmann::json{{"eventId", kEventId}, {"expenses", nlohmann::json::array()}};
  auto& rows = body["expenses"];

  constexpr std::int32_t kBatchLimit = 200;

  for (std::int32_t i = 1; i <= kBatchLimit + 1; ++i)
  {
    rows.push_back({{"id", i}, {"version", i + 1}});

    if (i == 1 || i == kBatchLimit)
    {
      auto const res = nest::server::parseEventAssignment(body.dump());
      REQUIRE(res.has_value());
      CHECK(res->eventId == kEventId);
      REQUIRE(res->expenses.size() == rows.size());
      CHECK(res->expenses.back().id == i);
      CHECK(res->expenses.back().version == i + 1);
    }
  }

  CHECK_FALSE(nest::server::parseEventAssignment(body.dump()).has_value());
}

TEST_CASE("parseEventAssignment - checks the object and each entry strictly")
{
  auto const refused = [](std::string const& body)
  {
    INFO(body);
    CHECK(codeOf(nest::server::parseEventAssignment(body)) == nest::Error::Code::InvalidInput);
  };
  auto const prefix = std::string{R"({"eventId":")"} + kEventId + R"(","expenses":)";

  for (auto const* const rows : {
         "null",
         "[]",
         R"({"id":1,"version":1})",
         "[null]",
         R"([{"id":1}])",
         R"([{"id":1,"version":"1"}])",
         R"([{"id":1.0,"version":1}])",
         R"([{"id":0,"version":1}])",
         R"([{"id":1,"version":-1}])",
         R"([{"id":1,"version":1,"extra":true}])",
         R"([{"id":1,"id":2,"version":1}])",
         R"([{"id":1,"version":1},{"id":1,"version":2}])",
       })
  {
    refused(prefix + rows + "}");
  }

  refused(prefix + R"([{"id":1,"version":1}],"extra":1})");
  refused(R"({"eventId":null,"expenses":[{"id":1,"version":1}]})");
  refused(R"({"eventId":"bad","expenses":[{"id":1,"version":1}]})");
  refused(R"({"expenses":[{"id":1,"version":1}]})");
  refused(std::string{R"({"eventId":")"} + kEventId + R"("})");
}

TEST_CASE("Texts lose the spaces around them, whatever kind these are")
{
  auto body = validBody();
  body["merchant"] = "\u00A0\u2003Summit\u00A0Store\u3000\uFEFF ";
  body["note"] = "\u00A0";
  auto const res = parseRequest(body);
  REQUIRE(res.has_value());
  CHECK(res->optMerchant == "Summit\u00A0Store");
  CHECK(res->note.empty());

  auto const adjustment = [](char const* const reason)
  {
    auto const draft = nlohmann::json{
      {"requestId", "6f1d0c1e-7f0a-4c6e-9d55-0123456789ab"},
      {"amount", 1},
      {"reason", reason},
      {"madeOn", "2027-01-31"},
    };
    return nest::server::parseAdjustmentDraft(draft.dump());
  };
  CHECK(adjustment("\u00A0r").has_value());
  CHECK_FALSE(adjustment("\u00A0").has_value());
}

TEST_CASE("parseMonthMemory - a note keeps its line breaks, up to 500 characters")
{
  constexpr std::size_t kNoteLimit = 500;
  auto const parse = [](std::string const& month, nlohmann::json const& body)
  { return nest::server::parseMonthMemory(month, body.dump()); };
  auto const text = std::string(kNoteLimit - 3, 'x') + "\n雪🏔";
  auto const res = parse("2027-02", {{"text", " " + text + " "}, {"version", 3}});
  REQUIRE(res.has_value());
  CHECK(res->month == "2027-02");
  CHECK(res->text == text);
  CHECK(res->version == 3);
  CHECK(parse("2027-02", {{"text", ""}, {"version", 0}}).has_value());

  for (auto const* const month : {"2027-2", "2027-00", ""})
  {
    INFO(month);
    CHECK(codeOf(parse(month, {{"text", text}, {"version", 0}})) == nest::Error::Code::InvalidInput);
  }

  for (auto const& body : std::to_array<nlohmann::json>({
         {{"text", text + "!"}, {"version", 0}},
         {{"text", "a\tb"}, {"version", 0}},
         {{"text", nullptr}, {"version", 0}},
         {{"text", "a"}},
         {{"text", "a"}, {"version", "0"}},
         {{"text", "a"}, {"version", -1}},
         {{"text", "a"}, {"version", nest::kMaxExactInteger}},
         {{"text", "a"}, {"version", 0}, {"month", "2027-02"}},
       }))
  {
    INFO(body.dump());
    CHECK(codeOf(parse("2027-02", body)) == nest::Error::Code::InvalidInput);
  }
}

TEST_CASE("parseLifeEvent - an event has a title of one line and two days that exist")
{
  constexpr std::size_t kTitleLimit = 64;
  constexpr std::size_t kStoryLimit = 500;
  auto const body = nlohmann::json{
    {"title", std::string(kTitleLimit - 1, 't') + "🏔"},
    {"note", std::string(kStoryLimit - 2, 'x') + "\n雪"},
    {"startsOn", "2027-01-31"},
    {"endsOn", "2028-02-29"},
    {"version", 2},
  };
  auto const res = nest::server::parseLifeEvent(kEventId, body.dump());
  REQUIRE(res.has_value());
  CHECK(res->id == kEventId);
  CHECK(res->title == body["title"].get<std::string>());
  CHECK(res->note == body["note"].get<std::string>());
  CHECK(res->startsOn == "2027-01-31");
  CHECK(res->endsOn == "2028-02-29");
  CHECK(res->version == 2);

  for (auto const* const id : {"", "0ED762D7-3F40-4493-9CD2-17CCE16C5639"})
  {
    INFO(id);
    CHECK(codeOf(nest::server::parseLifeEvent(id, body.dump())) == nest::Error::Code::InvalidInput);
  }

  for (auto const& change : std::to_array<nlohmann::json>({
         {{"title", " "}},
         {{"title", std::string(kTitleLimit + 1, 't')}},
         {{"title", "a\nb"}},
         {{"note", std::string(kStoryLimit + 1, 'x')}},
         {{"note", "a\tb"}},
         {{"note", nullptr}},
         {{"startsOn", "2027-01-32"}},
         {{"endsOn", "2027-02-29"}},
         {{"endsOn", "2027-01-30"}},
         {{"version", nullptr}},
         {{"version", -1}},
         {{"version", nest::kMaxExactInteger}},
         {{"id", kEventId}},
       }))
  {
    INFO(change.dump());
    auto changed = body;
    changed.update(change);
    CHECK(codeOf(nest::server::parseLifeEvent(kEventId, changed.dump())) == nest::Error::Code::InvalidInput);
  }
}

TEST_CASE("RequestBody - a bill has a merchant, and an amount or a skipped month only if there is one")
{
  auto const parse = [](nlohmann::json const& changes)
  {
    constexpr std::int64_t kUtilitiesCategory = 9;
    auto body = nlohmann::json{{"categoryId", kUtilitiesCategory}, {"merchant", " 供电公司 "}};
    body.update(changes);
    return nest::server::parseBillPut(body.dump());
  };
  auto const plainRes = parse(nlohmann::json::object());
  REQUIRE(plainRes.has_value());
  CHECK(plainRes->categoryId == 9);
  CHECK(plainRes->merchant == "供电公司");
  CHECK_FALSE(plainRes->optAmount.has_value());
  CHECK_FALSE(plainRes->optSkippedMonth.has_value());
  CHECK(parse({{"amount", nullptr}, {"skippedMonth", nullptr}}).has_value());
  auto const fullRes = parse({{"amount", 10'000'000}, {"skippedMonth", "2027-02"}});
  REQUIRE(fullRes.has_value());
  CHECK(fullRes->optAmount == 10'000'000);
  CHECK(fullRes->optSkippedMonth == std::chrono::year{2027} / std::chrono::February);

  for (auto const& bad : std::to_array<nlohmann::json>({
         {{"merchant", nullptr}},
         {{"merchant", "  "}},
         {{"categoryId", "9"}},
         {{"amount", 0}},
         {{"amount", -1}},
         {{"amount", 10'000'001}},
         {{"amount", "100"}},
         {{"skippedMonth", "2027-13"}},
         {{"skippedMonth", 202702}},
         {{"note", "n"}},
       }))
  {
    CAPTURE(bad.dump());
    CHECK_FALSE(parse(bad).has_value());
  }
}

TEST_CASE("parseVersionRequest - accepts exactly one integer version")
{
  CHECK(nest::server::parseVersionRequest(R"({"version": 2})") == 2);

  for (auto const* const body :
       {"", "2", "{}", R"({"version": "2"})", R"({"version": 2.0})", R"({"version": 2, "id": 1})"})
  {
    INFO(body);
    CHECK_FALSE(nest::server::parseVersionRequest(body).has_value());
  }
}
