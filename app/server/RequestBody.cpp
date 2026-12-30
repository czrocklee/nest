// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "RequestBody.h"

#include <nest/AdjustmentStore.h>
#include <nest/BillStore.h>
#include <nest/BudgetStore.h>
#include <nest/Calendar.h>
#include <nest/CatalogStore.h>
#include <nest/Currency.h>
#include <nest/Error.h>
#include <nest/ExpenseStore.h>
#include <nest/LedgerStore.h>
#include <nest/MemoryStore.h>
#include <nest/Uuid.h>

#include <nlohmann/json.hpp>
#include <nlohmann/json_fwd.hpp>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <exception>
#include <expected>
#include <format>
#include <initializer_list>
#include <limits>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

namespace nest::server
{
  namespace
  {
    using Json = nlohmann::json;

    constexpr std::size_t kMaxBodySize = 16UZ * 1024;

    std::unexpected<Error> invalid(std::string message)
    {
      return makeError(Error::Code::InvalidInput, std::move(message));
    }

    Result<std::int64_t> integerField(Json const& body, char const* const name)
    {
      auto const it = body.find(name);

      // Values above the int64 range are the only ones still unsigned here
      // that get() would wrap.
      if (it == body.end() || !it->is_number_integer() ||
          (it->is_number_unsigned() &&
           it->get<std::uint64_t>() > static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max())))
      {
        return invalid(std::format("{} must be an integer", name));
      }

      return it->get<std::int64_t>();
    }

    Result<std::string> stringField(Json const& body, char const* const name)
    {
      auto const it = body.find(name);

      if (it == body.end() || !it->is_string())
      {
        return invalid(std::format("{} must be a string", name));
      }

      return it->get<std::string>();
    }

    Result<std::string> uuidField(Json const& body, char const* const name)
    {
      auto idRes = stringField(body, name);

      if (!idRes || !isCanonicalUuid(*idRes))
      {
        return invalid(std::format("{} must be a canonical UUID", name));
      }

      return idRes;
    }

    // What shows as nothing: Unicode's White_Space without the control characters,
    // which are refused, and the byte order mark. The page trims the same.
    constexpr auto kSpaces = std::to_array<std::string_view>({
      " ",      "\u00A0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005", "\u2006",
      "\u2007", "\u2008", "\u2009", "\u200A", "\u2028", "\u2029", "\u202F", "\u205F", "\u3000", "\uFEFF",
    });

    std::string_view trimmed(std::string_view text)
    {
      while (true)
      {
        auto const size = text.size();

        for (auto const space : kSpaces)
        {
          if (text.starts_with(space))
          {
            text.remove_prefix(space.size());
          }

          if (text.ends_with(space))
          {
            text.remove_suffix(space.size());
          }
        }

        if (text.size() == size)
        {
          return text;
        }
      }
    }

    // Only shared memories can include line breaks.
    // The JSON parser has already refused invalid UTF-8, so every byte that is
    // not a continuation byte starts a character. Control characters are
    // refused here because SQLite's length() stops at NUL and its CHECK
    // constraints would miss them.
    Result<std::string> normalizeText(std::string_view const field,
                                      std::string_view const text,
                                      std::size_t const maxLength,
                                      bool const multiline = false)
    {
      constexpr std::uint8_t kAsciiDelete = 0x7FU;
      constexpr std::uint8_t kC1LeadByte = 0xC2U;
      constexpr std::uint8_t kLastC1TrailByte = 0x9FU;
      constexpr std::uint8_t kUtf8PrefixMask = 0xC0U;
      constexpr std::uint8_t kContinuationPrefix = 0x80U;

      auto const line = trimmed(text);
      std::size_t length = 0;

      for (std::size_t i = 0; i < line.size(); ++i)
      {
        auto const byte = static_cast<std::uint8_t>(line[i]);

        // U+0080 to U+009F are encoded as C2 80 to C2 9F.
        if ((byte < ' ' && (!multiline || byte != '\n')) || byte == kAsciiDelete ||
            (byte == kC1LeadByte && static_cast<std::uint8_t>(line[i + 1]) <= kLastC1TrailByte))
        {
          return invalid(std::format("{} contains a control character", field));
        }

        length += (byte & kUtf8PrefixMask) != kContinuationPrefix ? 1 : 0;

        if (length > maxLength)
        {
          return invalid(std::format("{} is longer than {} characters", field, maxLength));
        }
      }

      return std::string{line};
    }

    // Absent and null both mean "none".
    bool hasField(Json const& body, char const* const name)
    {
      auto const it = body.find(name);
      return it != body.end() && !it->is_null();
    }

    Result<std::string> optionalLine(Json const& body, char const* const name, std::size_t const maxLength)
    {
      if (!hasField(body, name))
      {
        return std::string{};
      }

      return stringField(body, name)
        .and_then([name, maxLength](std::string const& text) { return normalizeText(name, text, maxLength); });
    }

    Result<std::string> memoryText(Json const& body, char const* const name)
    {
      return stringField(body, name)
        .and_then([name](std::string const& text) { return normalizeText(name, text, kMaxMemoryLength, true); });
    }

    // nlohmann_json throws on syntax errors, invalid UTF-8 and trailing input.
    // The callback sees every key before equal ones collapse into the last.
    Result<Json> parseObject(std::string_view const text, std::initializer_list<std::string_view> const fields)
    {
      if (text.size() > kMaxBodySize)
      {
        return invalid("the request body is too large");
      }

      // The parser takes a raw NUL for the end of input and would ignore
      // whatever follows it.
      if (text.contains('\0'))
      {
        return invalid("the request body is not valid JSON");
      }

      try
      {
        std::size_t unmatchedKeys = 0;
        auto body = Json::parse(text,
                                [&](std::int32_t, Json::parse_event_t const event, Json& value)
                                {
                                  if (event == Json::parse_event_t::key)
                                  {
                                    ++unmatchedKeys;
                                  }
                                  else if (event == Json::parse_event_t::object_end)
                                  {
                                    unmatchedKeys -= value.size();
                                  }

                                  return true;
                                });

        if (!body.is_object())
        {
          return invalid("the request body must be a JSON object");
        }

        if (unmatchedKeys != 0)
        {
          return invalid("the request body repeats a field");
        }

        for (auto const& [name, value] : body.items())
        {
          if (!std::ranges::contains(fields, name))
          {
            return invalid("the request body has an unknown field");
          }
        }

        return body;
      }
      catch (std::exception const&)
      {
        return invalid("the request body is not valid JSON");
      }
    }

    Result<std::int64_t> signedAmount(Json const& body, std::int64_t const limit)
    {
      auto const res = integerField(body, "amount");

      if (res && (*res == 0 || *res < -limit || *res > limit))
      {
        return invalid(std::format("amount must be between -{0} and {0}, and not 0", limit));
      }

      return res;
    }

    Result<std::chrono::year_month_day> dateField(Json const& body, char const* const name)
    {
      auto const textRes = stringField(body, name);
      auto const optDate = textRes ? parseDate(*textRes) : std::nullopt;

      if (!optDate)
      {
        return invalid(std::format("{} must be a valid YYYY-MM-DD date", name));
      }

      return *optDate;
    }

    // Check the idempotency key or version before the resource's own fields.
    template<typename Draft>
    Result<Draft> parseDraft(std::string_view const text,
                             std::initializer_list<std::string_view> const fields,
                             auto const& read)
    {
      auto const bodyRes = parseObject(text, fields);

      if (!bodyRes)
      {
        return std::unexpected{bodyRes.error()};
      }

      auto idRes = uuidField(*bodyRes, "requestId");

      if (!idRes)
      {
        return std::unexpected{idRes.error()};
      }

      return read(*bodyRes, Draft{.requestId = std::move(*idRes)});
    }

    template<typename Update>
    Result<Update> parseUpdate(std::string_view const text,
                               std::initializer_list<std::string_view> const fields,
                               auto const& read)
    {
      auto const bodyRes = parseObject(text, fields);

      if (!bodyRes)
      {
        return std::unexpected{bodyRes.error()};
      }

      auto const versionRes = integerField(*bodyRes, "version");

      if (!versionRes)
      {
        return std::unexpected{versionRes.error()};
      }

      return read(*bodyRes, Update{.version = *versionRes});
    }

    // Version 0 creates a note or an event.
    template<typename Memory>
    Result<Memory> parseMemory(std::string_view const text,
                               std::initializer_list<std::string_view> const fields,
                               auto const& read)
    {
      return parseUpdate<Memory>(text,
                                 fields,
                                 [&](Json const& json, Memory memory) -> Result<Memory>
                                 {
                                   if (memory.version < 0 || memory.version >= kMaxExactInteger)
                                   {
                                     return invalid("version is out of range");
                                   }

                                   return read(json, std::move(memory));
                                 });
    }

    Result<Currency> currencyField(Json const& body, char const* const field, Currency const fallback)
    {
      if (!body.contains(field))
      {
        return fallback;
      }

      auto const textRes = stringField(body, field);
      auto const optCurrency = textRes ? parseCurrency(*textRes) : std::nullopt;

      if (!optCurrency)
      {
        return invalid(std::format("{} must be USD, EUR, GBP, JPY or CNY", field));
      }

      return *optCurrency;
    }

    template<typename Content>
    Result<Content> readExpense(Json const& body, Content content, std::optional<Currency> const optBase)
    {
      // With no matching ledger, only bills, omitted currency and explicit yen
      // always have the lower limit. Every other currency could be foreign.
      auto const base = optBase.value_or(Currency::Jpy);
      auto const currencyRes = currencyField(body, "currency", base);

      if (!currencyRes)
      {
        return std::unexpected{currencyRes.error()};
      }

      content.currency = *currencyRes;
      auto const limit = body.contains("billId") ? kMaxExpenseAmount : maxEnteredAmount(content.currency, base);
      auto const amountRes = signedAmount(body, limit);

      if (!amountRes)
      {
        return std::unexpected{amountRes.error()};
      }

      content.amount = *amountRes;
      auto const categoryRes = integerField(body, "categoryId");

      if (!categoryRes)
      {
        return std::unexpected{categoryRes.error()};
      }

      content.categoryId = *categoryRes;
      auto merchantRes = optionalLine(body, "merchant", kMaxMerchantLength);

      if (!merchantRes)
      {
        return std::unexpected{merchantRes.error()};
      }

      if (!merchantRes->empty())
      {
        content.optMerchant = std::move(*merchantRes);
      }

      auto noteRes = optionalLine(body, "note", kMaxNoteLength);

      if (!noteRes)
      {
        return std::unexpected{noteRes.error()};
      }

      content.note = std::move(*noteRes);
      auto const dateRes = dateField(body, "spentOn");

      if (!dateRes)
      {
        return std::unexpected{dateRes.error()};
      }

      content.spentOn = *dateRes;

      if (hasField(body, "eventId"))
      {
        auto idRes = uuidField(body, "eventId");

        if (!idRes)
        {
          return std::unexpected{idRes.error()};
        }

        content.optEventId = std::move(*idRes);
      }

      return content;
    }

    Result<ExpenseDraft> readExpenseDraft(Json const& body, ExpenseDraft draft, std::optional<Currency> const optBase)
    {
      auto draftRes = readExpense(body, std::move(draft), optBase);

      if (!draftRes || !body.contains("billId"))
      {
        return draftRes;
      }

      auto const idRes = integerField(body, "billId");

      if (!idRes || *idRes <= 0 || (optBase && draftRes->currency != *optBase) || draftRes->amount < 0 ||
          !draftRes->optMerchant)
      {
        return invalid("a bill needs a positive billId, a merchant and a positive amount in the ledger currency");
      }

      draftRes->optBillId = *idRes;
      return draftRes;
    }

    Result<std::string> requiredLine(Json const& body, char const* const name, std::size_t const maxLength)
    {
      auto lineRes = optionalLine(body, name, maxLength);

      if (lineRes && lineRes->empty())
      {
        return invalid(std::format("{} is required", name));
      }

      return lineRes;
    }

    template<typename Content>
    Result<Content> readCategory(Json const& body, Content content)
    {
      auto nameRes = requiredLine(body, "name", kMaxCategoryNameLength);

      if (!nameRes)
      {
        return std::unexpected{nameRes.error()};
      }

      auto iconRes = requiredLine(body, "icon", kMaxCategoryIconLength);

      if (!iconRes)
      {
        return std::unexpected{iconRes.error()};
      }

      content.name = std::move(*nameRes);
      content.icon = std::move(*iconRes);
      return content;
    }

    template<typename Request>
    Result<Request> readAdjustment(Json const& body, Request request)
    {
      auto const amountRes = signedAmount(body, kMaxAdjustment);

      if (!amountRes)
      {
        return std::unexpected{amountRes.error()};
      }

      auto reasonRes = requiredLine(body, "reason", kMaxReasonLength);

      if (!reasonRes)
      {
        return std::unexpected{reasonRes.error()};
      }

      auto const dateRes = dateField(body, "madeOn");

      if (!dateRes)
      {
        return std::unexpected{dateRes.error()};
      }

      request.content = {.amount = *amountRes, .reason = std::move(*reasonRes), .madeOn = *dateRes};
      return request;
    }

    Result<std::chrono::year_month> monthField(Json const& body, char const* const name)
    {
      auto const textRes = stringField(body, name);
      auto const optMonth = textRes ? parseMonth(*textRes) : std::nullopt;

      if (!optMonth)
      {
        return invalid(std::format("{} must be YYYY-MM", name));
      }

      return *optMonth;
    }

    Result<BillContent> readBill(Json const& body)
    {
      auto const categoryRes = integerField(body, "categoryId");

      if (!categoryRes)
      {
        return std::unexpected{categoryRes.error()};
      }

      auto merchantRes = requiredLine(body, "merchant", kMaxMerchantLength);

      if (!merchantRes)
      {
        return std::unexpected{merchantRes.error()};
      }

      auto bill = BillContent{.categoryId = *categoryRes, .merchant = std::move(*merchantRes)};

      if (hasField(body, "amount"))
      {
        auto const amountRes = integerField(body, "amount");

        if (!amountRes || *amountRes < 1 || *amountRes > kMaxExpenseAmount)
        {
          return invalid(std::format("amount must be an integer between 1 and {}, or null", kMaxExpenseAmount));
        }

        bill.optAmount = *amountRes;
      }

      if (hasField(body, "skippedMonth"))
      {
        auto const monthRes = monthField(body, "skippedMonth");

        if (!monthRes)
        {
          return std::unexpected{monthRes.error()};
        }

        bill.optSkippedMonth = *monthRes;
      }

      return bill;
    }

    // An edit of the budget that sets an amount.
    Result<BudgetEdit> readPut(Json const& body, std::chrono::year_month const month)
    {
      auto const revisionRes = integerField(body, "expectedRevision");

      if (!revisionRes)
      {
        return std::unexpected{revisionRes.error()};
      }

      return integerField(body, "amount")
        .transform([&](std::int64_t const amount)
                   { return BudgetEdit{.month = month, .optAmount = amount, .expectedRevision = *revisionRes}; });
    }

    Result<BudgetEdit> readPreview(Json const& body)
    {
      auto const monthRes = monthField(body, "month");

      if (!monthRes)
      {
        return std::unexpected{monthRes.error()};
      }

      auto const op = body.find("op");

      if (op != body.end() && *op == "put")
      {
        return readPut(body, *monthRes);
      }

      if (op == body.end() || *op != "delete")
      {
        return invalid(R"(op must be "put" or "delete")");
      }

      if (body.contains("amount"))
      {
        return invalid("a deletion has no amount");
      }

      return integerField(body, "expectedRevision")
        .transform([&](std::int64_t const revision)
                   { return BudgetEdit{.month = *monthRes, .expectedRevision = revision}; });
    }
  } // namespace

  Result<ExpenseDraft> parseExpenseRequest(std::string_view const body, std::optional<Currency> const optBase)
  {
    return parseDraft<ExpenseDraft>(
      body,
      {"requestId", "amount", "currency", "categoryId", "merchant", "note", "spentOn", "billId", "eventId"},
      [optBase](Json const& json, ExpenseDraft draft) { return readExpenseDraft(json, std::move(draft), optBase); });
  }

  Result<ExpenseUpdate> parseExpenseUpdate(std::string_view const body, std::optional<Currency> const optBase)
  {
    return parseUpdate<ExpenseUpdate>(
      body,
      {"version", "amount", "currency", "categoryId", "merchant", "note", "spentOn", "eventId"},
      [optBase](Json const& json, ExpenseUpdate update) { return readExpense(json, std::move(update), optBase); });
  }

  Result<EventAssignment> parseEventAssignment(std::string_view const body)
  {
    auto const bodyRes = parseObject(body, {"eventId", "expenses"});

    if (!bodyRes)
    {
      return std::unexpected{bodyRes.error()};
    }

    auto eventRes = uuidField(*bodyRes, "eventId");

    if (!eventRes)
    {
      return std::unexpected{eventRes.error()};
    }

    auto const rows = bodyRes->find("expenses");

    if (rows == bodyRes->end() || !rows->is_array() || rows->empty() || rows->size() > kMaxEventAssignmentSize)
    {
      return invalid(std::format("expenses must be an array of 1 to {} entries", kMaxEventAssignmentSize));
    }

    auto assignment = EventAssignment{.eventId = std::move(*eventRes)};
    assignment.expenses.reserve(rows->size());

    for (auto const& row : *rows)
    {
      auto const idRes = integerField(row, "id");
      auto const versionRes = integerField(row, "version");

      if (row.size() != 2 || !idRes || *idRes <= 0 || !versionRes || *versionRes <= 0)
      {
        return invalid("each expense must have only a positive integer id and version");
      }

      if (std::ranges::contains(assignment.expenses, *idRes, &ExpenseVersion::id))
      {
        return invalid("expenses must not repeat an id");
      }

      assignment.expenses.push_back({.id = *idRes, .version = *versionRes});
    }

    return assignment;
  }

  Result<std::int64_t> parseVersionRequest(std::string_view const body)
  {
    return parseObject(body, {"version"}).and_then([](Json const& json) { return integerField(json, "version"); });
  }

  Result<CategoryDraft> parseCategoryDraft(std::string_view const body)
  {
    return parseDraft<CategoryDraft>(body, {"requestId", "name", "icon"}, readCategory<CategoryDraft>);
  }

  Result<CategoryUpdate> parseCategoryUpdate(std::string_view const body)
  {
    return parseUpdate<CategoryUpdate>(body, {"version", "name", "icon"}, readCategory<CategoryUpdate>);
  }

  Result<AdjustmentDraft> parseAdjustmentDraft(std::string_view const body)
  {
    return parseDraft<AdjustmentDraft>(
      body, {"requestId", "amount", "reason", "madeOn"}, readAdjustment<AdjustmentDraft>);
  }

  Result<AdjustmentUpdate> parseAdjustmentUpdate(std::string_view const body)
  {
    return parseUpdate<AdjustmentUpdate>(
      body, {"version", "amount", "reason", "madeOn"}, readAdjustment<AdjustmentUpdate>);
  }

  Result<BillContent> parseBillPut(std::string_view const body)
  {
    return parseObject(body, {"categoryId", "merchant", "amount", "skippedMonth"}).and_then(readBill);
  }

  Result<BudgetEdit> parseBudgetPreview(std::string_view const body)
  {
    return parseObject(body, {"expectedRevision", "op", "month", "amount"}).and_then(readPreview);
  }

  Result<BudgetPut> parseBudgetPut(std::chrono::year_month const month, std::string_view const body)
  {
    return parseObject(body, {"expectedRevision", "expectedAsOfMonth", "amount"})
      .and_then(
        [month](Json const& json) -> Result<BudgetPut>
        {
          auto const editRes = readPut(json, month);

          if (!editRes)
          {
            return std::unexpected{editRes.error()};
          }

          return monthField(json, "expectedAsOfMonth")
            .transform([&](std::chrono::year_month const asOf)
                       { return BudgetPut{.edit = *editRes, .expectedAsOfMonth = asOf}; });
        });
  }

  Result<MonthMemory> parseMonthMemory(std::string const& month, std::string_view const body)
  {
    if (!parseMonth(month))
    {
      return invalid("the month in the URL must be YYYY-MM");
    }

    return parseMemory<MonthMemory>(body,
                                    {"text", "version"},
                                    [&](Json const& json, MonthMemory memory)
                                    {
                                      return memoryText(json, "text")
                                        .transform(
                                          [&](std::string text)
                                          {
                                            memory.month = month;
                                            memory.text = std::move(text);
                                            return std::move(memory);
                                          });
                                    });
  }

  Result<LifeEvent> parseLifeEvent(std::string const& id, std::string_view const body)
  {
    if (!isCanonicalUuid(id))
    {
      return invalid("the event ID in the URL must be a canonical UUID");
    }

    return parseMemory<LifeEvent>(body,
                                  {"title", "note", "startsOn", "endsOn", "version"},
                                  [&](Json const& json, LifeEvent event) -> Result<LifeEvent>
                                  {
                                    auto titleRes = requiredLine(json, "title", kMaxEventTitleLength);

                                    if (!titleRes)
                                    {
                                      return std::unexpected{titleRes.error()};
                                    }

                                    auto noteRes = memoryText(json, "note");

                                    if (!noteRes)
                                    {
                                      return std::unexpected{noteRes.error()};
                                    }

                                    auto const startRes = dateField(json, "startsOn");

                                    if (!startRes)
                                    {
                                      return std::unexpected{startRes.error()};
                                    }

                                    auto const endRes = dateField(json, "endsOn");

                                    if (!endRes)
                                    {
                                      return std::unexpected{endRes.error()};
                                    }

                                    if (*endRes < *startRes)
                                    {
                                      return invalid("endsOn must not be before startsOn");
                                    }

                                    event.id = id;
                                    event.title = std::move(*titleRes);
                                    event.note = std::move(*noteRes);
                                    event.startsOn = formatDate(*startRes);
                                    event.endsOn = formatDate(*endRes);
                                    return event;
                                  });
  }

  Result<LedgerSetup> parseLedgerSetup(std::string_view const body)
  {
    return parseObject(body, {"startMonth", "initialBudget", "baseCurrency"})
      .and_then(
        [](Json const& json) -> Result<LedgerSetup>
        {
          auto const monthRes = monthField(json, "startMonth");

          if (!monthRes)
          {
            return std::unexpected{monthRes.error()};
          }

          auto const currencyRes = currencyField(json, "baseCurrency", Currency::Jpy);

          if (!currencyRes)
          {
            return std::unexpected{currencyRes.error()};
          }

          return integerField(json, "initialBudget")
            .transform(
              [&](std::int64_t const amount)
              { return LedgerSetup{.startMonth = *monthRes, .initialBudget = amount, .baseCurrency = *currencyRes}; });
        });
  }
} // namespace nest::server
