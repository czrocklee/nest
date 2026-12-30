// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "Server.h"

#include "HealthListener.h"
#include "RequestBody.h"
#include "ServerOptions.h"
#include <nest/AccessVerifier.h>
#include <nest/AdjustmentStore.h>
#include <nest/AuditHistory.h>
#include <nest/BalanceProjection.h>
#include <nest/BillStore.h>
#include <nest/BudgetStore.h>
#include <nest/Calendar.h>
#include <nest/CatalogStore.h>
#include <nest/Currency.h>
#include <nest/Database.h>
#include <nest/Error.h>
#include <nest/ExchangeRate.h>
#include <nest/ExpenseStore.h>
#include <nest/LedgerStore.h>
#include <nest/Members.h>
#include <nest/MemoryStore.h>
#include <nest/Uuid.h>
#include <nest/detail/Json.h>
#include <nest/detail/Text.h>

#include <SQLiteCpp/Database.h>
#include <crow/app.h>
#include <crow/common.h>
#include <crow/http_request.h>
#include <crow/http_response.h>
#include <crow/logging.h>
#include <glaze/core/common.hpp>
#include <glaze/forward.hpp>
#include <glaze/util/parse.hpp>

#include <algorithm>
#include <array>
#include <charconv>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <expected>
#include <filesystem>
#include <format>
#include <fstream>
#include <functional>
#include <future>
#include <ios>
#include <optional>
#include <ranges>
#include <sstream>
#include <string>
#include <string_view>
#include <system_error>
#include <tuple>
#include <utility>
#include <vector>

using nest::detail::JsonMeta;

namespace nest
{
  constexpr auto kCategoryFields = glz::object(&Category::id,
                                               "requestId",
                                               &Category::optRequestId,
                                               &Category::name,
                                               &Category::icon,
                                               &Category::version);

  constexpr auto kCatalogFields =
    glz::object("epoch", &Catalog::optEpoch, &Catalog::categories, &Catalog::byUse, &Catalog::lately);

  constexpr auto kAnniversaryFields = glz::object(&Anniversary::spentOn,
                                                  "merchant",
                                                  &Anniversary::optMerchant,
                                                  &Anniversary::note,
                                                  "eventId",
                                                  &Anniversary::optEventId,
                                                  &Anniversary::amount);

  constexpr auto kMemoriesFields = glz::object(&Memories::epoch,
                                               &Memories::notes,
                                               &Memories::events,
                                               &Memories::months,
                                               &Memories::totals,
                                               "anniversary",
                                               &Memories::optAnniversary);
} // namespace nest

template<>
struct glz::meta<nest::Category> final : JsonMeta<nest::kCategoryFields>
{};

template<>
struct glz::meta<nest::Catalog> final : JsonMeta<nest::kCatalogFields>
{};

template<>
struct glz::meta<nest::Anniversary> final : JsonMeta<nest::kAnniversaryFields>
{};

template<>
struct glz::meta<nest::Memories> final : JsonMeta<nest::kMemoriesFields>
{};

namespace nest::server
{
  struct ExpenseReply final
  {
    std::int64_t id = 0;
    std::string requestId{};
    std::int64_t amount = 0;
    std::string_view currency{}; // as entered; amount is in the ledger's minor units
    std::optional<std::int64_t> optOriginalAmount{};
    std::optional<std::int64_t> optRateMicro{};
    std::optional<std::string> optRateDate{};
    std::int64_t categoryId = 0;
    std::optional<std::string> optMerchant{};
    std::string note{};
    std::string spentOn{};
    std::optional<std::string> optEventId{};
    std::int64_t version = 0;
    bool modified = false;
    std::string createdBy{};
    std::string createdByName{};
    std::string createdAt{};
    std::optional<std::string> optDeletedAt{};
  };

  struct AdjustmentReply final
  {
    std::int64_t id = 0;
    std::string requestId{};
    std::int64_t amount = 0;
    std::string reason{};
    std::string madeOn{};
    std::int64_t version = 0;
    std::string createdBy{};
    std::string createdByName{};
    std::optional<std::string> optDeletedAt{};
  };

  struct AuditReply final
  {
    std::int64_t id = 0;
    std::string_view at{};
    std::string_view actor{};
    std::string actorName{};
    std::string_view command{};
    std::string_view entityId{};
    std::optional<glz::raw_json_view> optBefore{};
    std::optional<glz::raw_json_view> optAfter{};
  };

  struct MonthSpendingReply final
  {
    std::string month{};
    std::int64_t base = 0;
    std::int64_t spent = 0;
  };

  constexpr auto kExpenseReplyFields = glz::object(&ExpenseReply::id,
                                                   &ExpenseReply::requestId,
                                                   &ExpenseReply::amount,
                                                   &ExpenseReply::currency,
                                                   "originalAmount",
                                                   &ExpenseReply::optOriginalAmount,
                                                   "rateMicro",
                                                   &ExpenseReply::optRateMicro,
                                                   "rateDate",
                                                   &ExpenseReply::optRateDate,
                                                   &ExpenseReply::categoryId,
                                                   "merchant",
                                                   &ExpenseReply::optMerchant,
                                                   &ExpenseReply::note,
                                                   &ExpenseReply::spentOn,
                                                   "eventId",
                                                   &ExpenseReply::optEventId,
                                                   &ExpenseReply::version,
                                                   &ExpenseReply::modified,
                                                   &ExpenseReply::createdBy,
                                                   &ExpenseReply::createdByName,
                                                   &ExpenseReply::createdAt,
                                                   "deletedAt",
                                                   &ExpenseReply::optDeletedAt);

  constexpr auto kAdjustmentReplyFields = glz::object(&AdjustmentReply::id,
                                                      &AdjustmentReply::requestId,
                                                      &AdjustmentReply::amount,
                                                      &AdjustmentReply::reason,
                                                      &AdjustmentReply::madeOn,
                                                      &AdjustmentReply::version,
                                                      &AdjustmentReply::createdBy,
                                                      &AdjustmentReply::createdByName,
                                                      "deletedAt",
                                                      &AdjustmentReply::optDeletedAt);

  constexpr auto kAuditReplyFields = glz::object(&AuditReply::id,
                                                 &AuditReply::at,
                                                 &AuditReply::actor,
                                                 &AuditReply::actorName,
                                                 &AuditReply::command,
                                                 &AuditReply::entityId,
                                                 "before",
                                                 &AuditReply::optBefore,
                                                 "after",
                                                 &AuditReply::optAfter);
} // namespace nest::server

template<>
struct glz::meta<nest::server::ExpenseReply> final : JsonMeta<nest::server::kExpenseReplyFields>
{};

template<>
struct glz::meta<nest::server::AdjustmentReply> final : JsonMeta<nest::server::kAdjustmentReplyFields>
{};

template<>
struct glz::meta<nest::server::AuditReply> final : JsonMeta<nest::server::kAuditReplyFields>
{};

namespace nest::server
{
  namespace
  {
    constexpr auto kLoopback = "127.0.0.1";
    constexpr auto kStartupTimeout = std::chrono::milliseconds{5000};
    constexpr auto kAssertionHeader = "Cf-Access-Jwt-Assertion";
    constexpr auto kMemberHeader = "X-Nest-Member";
    constexpr auto kEpochHeader = "X-Nest-Epoch";

    void logServer(std::string_view const message)
    {
      // A transient write failure must not silence subsequent requests' diagnostics.
      auto const line = std::format("nest-server: {}\n", message);
      std::fwrite(line.data(), 1, line.size(), stderr);
    }

    std::int32_t httpStatusFor(Error::Code const code) noexcept
    {
      switch (code)
      {
        case Error::Code::InvalidInput: return crow::status::BAD_REQUEST;
        case Error::Code::Unauthenticated: return crow::status::UNAUTHORIZED;
        case Error::Code::Forbidden:
        case Error::Code::OriginMismatch: return crow::status::FORBIDDEN;
        case Error::Code::NotFound: return crow::status::NOT_FOUND;
        case Error::Code::BudgetRevisionConflict:
        case Error::Code::CategoryNameTaken:
        case Error::Code::LedgerInitialized:
        case Error::Code::LedgerNotInitialized:
        case Error::Code::LedgerNotStarted:
        case Error::Code::LedgerRestored:
        case Error::Code::MemberMismatch:
        case Error::Code::PreviewStale:
        case Error::Code::RequestAbandoned:
        case Error::Code::BillNotDue:
        case Error::Code::RequestIdConflict:
        case Error::Code::VersionConflict: return crow::status::CONFLICT;
        case Error::Code::Busy:
        case Error::Code::Unavailable: return crow::status::SERVICE_UNAVAILABLE;
        case Error::Code::IncompatibleDatabase:
        case Error::Code::Storage:
        case Error::Code::Internal: return crow::status::INTERNAL_SERVER_ERROR;
      }

      return crow::status::INTERNAL_SERVER_ERROR;
    }

    template<typename Body>
    crow::response jsonResponse(std::int32_t const status, Body const& body)
    {
      auto response = crow::response{status};

      if (!detail::tryWriteResponseJson(body, response.body))
      {
        logServer("cannot serialize API response");
        response.code = crow::status::INTERNAL_SERVER_ERROR;
        response.body = R"({"error":{"code":"internal","message":"internal error"}})";
      }

      response.set_header("Content-Type", "application/json");
      response.set_header("Cache-Control", "no-store");
      return response;
    }

    auto errorReply(std::string_view const code, std::string_view const message)
    {
      return glz::obj{"error", glz::obj{"code", code, "message", message}};
    }

    crow::response errorResponse(Error const& error)
    {
      // Internal failures stay in the log; the client learns only the code.
      auto const status = httpStatusFor(error.code);

      if (status == crow::status::INTERNAL_SERVER_ERROR)
      {
        logServer(error.message);
        return jsonResponse(status, errorReply(errorCodeName(error.code), "internal error"));
      }

      auto const reply = errorReply(errorCodeName(error.code), error.message);

      if (error.optEpoch)
      {
        return jsonResponse(status, glz::merge{reply, glz::obj{"epoch", *error.optEpoch}});
      }

      return jsonResponse(status, reply);
    }

    crow::response methodNotAllowed()
    {
      return jsonResponse(
        crow::status::METHOD_NOT_ALLOWED, errorReply("method_not_allowed", "method not allowed for this endpoint"));
    }

    std::chrono::sys_seconds now()
    {
      return std::chrono::floor<std::chrono::seconds>(std::chrono::system_clock::now());
    }

    struct HandlerContext final
    {
      AccessVerifier& verifier;
      Members const& members;
      std::string_view publicOrigin{};
      Database& database;
      Calendar const& calendar;
      RateBook& rates;
    };

    struct MemberRequest final
    {
      crow::request const& http;
      HandlerContext const& context;
      Member const& member;
    };

    // Every API handler runs only for a verified, whitelisted member.
    template<typename Handler>
    auto forMembers(HandlerContext const& context, Handler handler)
    {
      return [&context, handler](crow::request const& request, auto const&... parameters) -> crow::response
      {
        auto const memberRes =
          admitMember(context.verifier, context.members, request.get_header_value(kAssertionHeader), now());

        if (!memberRes)
        {
          // Key-set failures stay in the log; the client only learns that
          // verification is unavailable.
          if (memberRes.error().code == Error::Code::Unavailable)
          {
            logServer(memberRes.error().message);
            return errorResponse(
              Error{.code = Error::Code::Unavailable, .message = "Access verification is unavailable"});
          }

          return errorResponse(memberRes.error());
        }

        return handler(MemberRequest{.http = request, .context = context, .member = *memberRes}, parameters...);
      };
    }

    // The media type without its parameters, compared case-insensitively.
    bool isJsonContentType(std::string_view const header)
    {
      auto const type = header.substr(0, header.find(';'));
      auto const trimmed = type.substr(0, type.find_last_not_of(" \t") + 1);
      return detail::lowercaseAscii(trimmed) == "application/json";
    }

    // Only the assertion determines the actor. The header can only veto a
    // write from a page loaded for a different member (design §7.3).
    Result<> checkWriteHeaders(MemberRequest const& write)
    {
      auto const& [request, context, member] = write;
      auto const& named = request.get_header_value(kMemberHeader);

      if (named.empty())
      {
        return makeError(Error::Code::InvalidInput, std::format("{} is required", kMemberHeader));
      }

      if (auto const optNamed = context.members.find(named); !optNamed || optNamed->email != member.email)
      {
        return makeError(Error::Code::MemberMismatch, "this page was loaded for another member");
      }

      // Present but empty is still an origin that does not match.
      if (request.headers.contains("Origin") && request.get_header_value("Origin") != context.publicOrigin)
      {
        return makeError(Error::Code::OriginMismatch, "the request comes from another origin");
      }

      if (!isJsonContentType(request.get_header_value("Content-Type")))
      {
        return makeError(Error::Code::InvalidInput, "Content-Type must be application/json");
      }

      return {};
    }

    Result<std::string> requestedEpoch(crow::request const& request)
    {
      auto epoch = request.get_header_value(kEpochHeader);

      if (!isCanonicalUuid(epoch))
      {
        return makeError(Error::Code::InvalidInput, std::format("{} must be a canonical UUID", kEpochHeader));
      }

      return epoch;
    }

    // A query parameter, or nothing when it is absent. Crow's own parser takes
    // the first of several and stops at a second '=', so this reads the URL
    // itself. Names and values here are plain words and numbers, so nothing is
    // decoded: an encoded name is refused, since it could hide a second
    // parameter, and an encoded value fails the caller's check.
    Result<std::optional<std::string_view>> queryParameter(crow::request const& request, std::string_view const name)
    {
      auto const url = std::string_view{request.raw_url};
      auto const start = url.find('?');
      auto optValue = std::optional<std::string_view>{};

      if (start == std::string_view::npos)
      {
        return optValue;
      }

      for (auto const part : std::views::split(url.substr(start + 1), '&'))
      {
        auto const pair = std::string_view{part};
        auto const separator = pair.find('=');
        auto const key = pair.substr(0, separator);

        if (key.contains('%'))
        {
          return makeError(Error::Code::InvalidInput, "a parameter name is encoded");
        }

        if (key != name)
        {
          continue;
        }

        if (optValue)
        {
          return makeError(Error::Code::InvalidInput, std::format("{} is given more than once", name));
        }

        optValue.emplace(separator == std::string_view::npos ? "" : pair.substr(separator + 1));
      }

      return optValue;
    }

    // The month query parameter; the current month when absent.
    Result<std::chrono::year_month> requestedMonth(crow::request const& request,
                                                   std::chrono::year_month const currentMonth)
    {
      auto const res = queryParameter(request, "month");

      if (!res)
      {
        return std::unexpected{res.error()};
      }

      if (!*res)
      {
        return currentMonth;
      }

      if (auto const optMonth = parseMonth(**res))
      {
        return *optMonth;
      }

      return makeError(Error::Code::InvalidInput, "month must be YYYY-MM");
    }

    // Answers a refusal. One about a state that the page did not know also
    // carries that state, read by current(store) while the connection is still
    // held (design §7.3).
    template<typename Store, typename Current>
    crow::response refuse(Store const& store, Error const& error, Current const& current)
    {
      switch (error.code)
      {
        case Error::Code::BudgetRevisionConflict:
        case Error::Code::CategoryNameTaken:
        case Error::Code::RequestIdConflict:
        case Error::Code::VersionConflict: break;
        default: return errorResponse(error);
      }

      auto const currentRes = current(store);
      return currentRes ? jsonResponse(crow::status::CONFLICT,
                                       glz::merge{errorReply(errorCodeName(error.code), error.message), *currentRes})
                        : errorResponse(currentRes.error());
    }

    struct WriteRequest final
    {
      crow::request const& http;
      HandlerContext const& context;
      std::string const& actor;
      std::string const& epoch;
    };

    // Check the headers before parsing anything (design §7.3). The store
    // compares the supplied epoch with the ledger inside its transaction.
    template<typename Handler>
    auto forWriters(HandlerContext const& context, Handler handler)
    {
      return forMembers(
        context,
        [handler](MemberRequest const& request, auto const&... parameters) -> crow::response
        {
          auto const epochRes = checkWriteHeaders(request).and_then([&] { return requestedEpoch(request.http); });

          if (!epochRes)
          {
            return errorResponse(epochRes.error());
          }

          if (request.http.method == crow::HTTPMethod::Delete && !request.http.body.empty())
          {
            return errorResponse({.code = Error::Code::InvalidInput, .message = "a DELETE request has no body"});
          }

          return handler(WriteRequest{request.http, request.context, request.member.email, *epochRes}, parameters...);
        });
    }

    // Sample the clock only once the writer holds the connection: in particular,
    // a budget preview can become stale while the request waits.
    template<typename Store, typename Content, typename Handler>
    crow::response withWriter(WriteRequest const& request, Result<Content> const& contentRes, Handler const& handler)
    {
      if (!contentRes)
      {
        return errorResponse(contentRes.error());
      }

      return request.context.database.exclusive(
        [&](SQLite::Database& connection)
        {
          auto const writtenAt = now();
          auto const writer = Writer{
            .actor = request.actor,
            .epoch = request.epoch,
            .writtenAt = writtenAt,
            .today = request.context.calendar.localDate(writtenAt),
          };
          auto store = Store{connection};
          return handler(store, *contentRes, writer);
        });
    }

    template<typename Store, typename Content, typename Operation, typename Reply, typename Current>
    crow::response answerWrite(WriteRequest const& request,
                               Result<Content> const& contentRes,
                               Operation const& operation,
                               Reply const& reply,
                               Current const& current)
    {
      return withWriter<Store>(request,
                               contentRes,
                               [&](Store& store, Content const& content, Writer const& writer)
                               {
                                 auto const res = std::invoke(operation, store, content, writer);
                                 return res ? reply(*res) : refuse(store, res.error(), current);
                               });
    }

    // Who wrote something, by name while they are on the member list.
    std::string displayName(std::string const& email, Members const& members)
    {
      auto const optMember = members.find(email);
      return optMember ? optMember->name : email;
    }

    ExpenseReply expenseReply(Expense const& expense, Members const& members)
    {
      auto reply = ExpenseReply{
        .id = expense.id,
        .requestId = expense.requestId,
        .amount = expense.amount,
        .currency = currencyName(expense.currency),
        .categoryId = expense.categoryId,
        .optMerchant = expense.optMerchant,
        .note = expense.note,
        .spentOn = expense.spentOn,
        .optEventId = expense.optEventId,
        .version = expense.version,
        .modified = expense.version > 1,
        .createdBy = expense.createdBy,
        .createdByName = displayName(expense.createdBy, members),
        .createdAt = expense.createdAt,
        .optDeletedAt = expense.optDeletedAt,
      };

      if (expense.optConversion)
      {
        reply.optOriginalAmount = expense.optConversion->originalAmount;
        reply.optRateMicro = expense.optConversion->rate.micro;
        reply.optRateDate = formatDate(expense.optConversion->rate.date);
      }

      return reply;
    }

    auto expenseReplies(std::vector<Expense> const& expenses, Members const& members)
    {
      return expenses | std::views::transform([&](Expense const& expense) { return expenseReply(expense, members); });
    }

    Result<LedgerState> ledgerState(HandlerContext const& context)
    {
      return context.database.exclusive([&](SQLite::Database& connection)
                                        { return LedgerStore{connection}.read(context.calendar.localMonth(now())); });
    }

    Result<ExchangeRate> findRate(HandlerContext const& context,
                                  CurrencyPair const pair,
                                  std::chrono::year_month_day const day)
    {
      auto rateRes = context.rates.rateFor(pair, day, now());

      if (rateRes)
      {
        return rateRes;
      }

      logServer(rateRes.error().message);
      auto const storedRes = context.database.exclusive([&](SQLite::Database& connection)
                                                        { return ExpenseStore{connection}.findRate(pair, day); });

      if (!storedRes)
      {
        return std::unexpected{storedRes.error()};
      }

      if (!*storedRes)
      {
        return makeError(Error::Code::Unavailable, "no exchange rate is available");
      }

      return **storedRes;
    }

    // A replacement ledger's currency says nothing about the old request.
    // The store still checks the epoch inside the write transaction.
    std::optional<Currency> expenseBase(LedgerState const& ledger, std::string const& epoch)
    {
      return ledger.optEpoch == epoch ? std::optional{ledger.baseCurrency} : std::nullopt;
    }

    // Fetch outside the transaction. Only the transaction can decide whether a
    // missing rate matters, since another request can settle the ID in the meantime.
    template<typename Content, typename NeedsRate>
    Result<std::optional<ExchangeRate>> rateOf(WriteRequest const& request,
                                               LedgerState const& ledger,
                                               Result<Content> const& contentRes,
                                               NeedsRate const& needsRate)
    {
      auto const optBase = expenseBase(ledger, request.epoch);

      if (!contentRes || !optBase || contentRes->currency == *optBase)
      {
        return std::nullopt;
      }

      auto const& context = request.context;
      auto const neededRes =
        context.database.exclusive([&](SQLite::Database& connection) { return needsRate(ExpenseStore{connection}); });

      if (!neededRes)
      {
        return std::unexpected{neededRes.error()};
      }

      // Skip the lookup (and its pair-wide cooldown), not the write transaction:
      // replay and conflicts take precedence over the date checked there.
      if (!*neededRes || !requireEntryDate(ledger, contentRes->spentOn, context.calendar.localDate(now()), "spentOn"))
      {
        return std::nullopt;
      }

      return findRate(context, {contentRes->currency, *optBase}, contentRes->spentOn);
    }

    // A request abandoned by the other member has no expense. Send an explicit null.
    auto currentExpense(Result<std::optional<Expense>> const& res, Members const& members)
    {
      return res.transform(
        [&](std::optional<Expense> const& optExpense)
        {
          return glz::obj{
            "expense",
            optExpense.transform([&](Expense const& expense) { return expenseReply(expense, members); }),
          };
        });
    }

    crow::response createExpense(WriteRequest const& request, std::function<void()> const& beforeCreate)
    {
      auto const ledgerRes = ledgerState(request.context);

      if (!ledgerRes)
      {
        return errorResponse(ledgerRes.error());
      }

      auto const draftRes = parseExpenseRequest(request.http.body, expenseBase(*ledgerRes, request.epoch));
      auto const rateRes = rateOf(
        request, *ledgerRes, draftRes, [&](ExpenseStore const& store) { return store.needsRate(draftRes->requestId); });

      if (beforeCreate && draftRes)
      {
        beforeCreate();
      }

      return answerWrite<ExpenseStore>(
        request,
        draftRes,
        [&rateRes](ExpenseStore& store, ExpenseDraft const& draft, Writer const& writer)
        { return store.create(draft, writer, rateRes); },
        [&](ExpenseCreation const& creation)
        {
          return jsonResponse(creation.isReplay ? crow::status::OK : crow::status::CREATED,
                              expenseReply(creation.expense, request.context.members));
        },
        [&](ExpenseStore const& store)
        { return currentExpense(store.findConflicting(draftRes->requestId), request.context.members); });
    }

    crow::response abandonRequest(WriteRequest const& request, std::string const& requestId)
    {
      if (!request.http.body.empty())
      {
        return errorResponse({.code = Error::Code::InvalidInput, .message = "an abandon request has no body"});
      }

      if (!isCanonicalUuid(requestId))
      {
        return errorResponse({.code = Error::Code::InvalidInput, .message = "requestId must be a canonical UUID"});
      }

      return answerWrite<ExpenseStore>(
        request,
        Result<std::string>{requestId},
        &ExpenseStore::abandon,
        [&](std::optional<Expense> const& optExpense)
        {
          if (!optExpense)
          {
            return jsonResponse(crow::status::OK, glz::obj{"status", "abandoned"});
          }

          return jsonResponse(
            crow::status::OK,
            glz::obj{"status", "stored", "expense", expenseReply(*optExpense, request.context.members)});
        },
        [&](ExpenseStore const& store)
        { return currentExpense(store.findConflicting(requestId), request.context.members); });
    }

    template<typename Content, typename Operation>
    crow::response changeExpense(WriteRequest const& request,
                                 std::int64_t const id,
                                 Result<Content> const& contentRes,
                                 Operation const& operation)
    {
      return answerWrite<ExpenseStore>(
        request,
        contentRes,
        operation,
        [&](Expense const& expense)
        { return jsonResponse(crow::status::OK, expenseReply(expense, request.context.members)); },
        [&](ExpenseStore const& store) { return currentExpense(store.find(id), request.context.members); });
    }

    // A query parameter that is a number, or nothing when it is absent.
    Result<std::optional<std::int64_t>> integerParameter(crow::request const& request, std::string_view const name)
    {
      auto const res = queryParameter(request, name);

      if (!res)
      {
        return std::unexpected{res.error()};
      }

      if (!*res)
      {
        return std::nullopt;
      }

      auto const optValue = detail::parseNumber<std::int64_t>(**res);

      if (!optValue)
      {
        return makeError(Error::Code::InvalidInput, std::format("{} must be an integer", name));
      }

      return optValue;
    }

    // A number that a DELETE names in its URL, the only place for it.
    Result<std::int64_t> requestedInteger(crow::request const& request, std::string_view const name)
    {
      auto const res = integerParameter(request, name);

      if (!res)
      {
        return std::unexpected{res.error()};
      }

      if (!*res)
      {
        return makeError(Error::Code::InvalidInput, std::format("{} must be an integer", name));
      }

      return **res;
    }

    crow::response updateExpense(WriteRequest const& request, std::int64_t const id)
    {
      auto const ledgerRes = ledgerState(request.context);

      if (!ledgerRes)
      {
        return errorResponse(ledgerRes.error());
      }

      auto const updateRes = parseExpenseUpdate(request.http.body, expenseBase(*ledgerRes, request.epoch));
      auto const rateRes = rateOf(
        request, *ledgerRes, updateRes, [&](ExpenseStore const& store) { return store.needsRate(id, *updateRes); });
      return changeExpense(request,
                           id,
                           updateRes,
                           [&](ExpenseStore& store, ExpenseUpdate const& update, Writer const& writer)
                           { return store.update(id, update, writer, rateRes); });
    }

    crow::response setExpenseDeleted(WriteRequest const& request, std::int64_t const id)
    {
      auto const isDeleted = request.http.method == crow::HTTPMethod::Delete;
      return changeExpense(
        request,
        id,
        isDeleted ? requestedInteger(request.http, "version") : parseVersionRequest(request.http.body),
        [&](ExpenseStore& store, std::int64_t const version, Writer const& writer)
        { return store.setDeleted(id, version, isDeleted, writer); });
    }

    // "true" or "false"; absent means false.
    Result<bool> requestedFlag(crow::request const& request, std::string_view const name)
    {
      auto const res = queryParameter(request, name);

      if (!res)
      {
        return std::unexpected{res.error()};
      }

      auto const text = res->value_or("false");

      if (text != "true" && text != "false")
      {
        return makeError(Error::Code::InvalidInput, std::format("{} must be true or false", name));
      }

      return text == "true";
    }

    crow::response listExpenses(MemberRequest const& request)
    {
      auto const& context = request.context;
      auto const currentMonth = context.calendar.localMonth(now());
      auto const monthRes = requestedMonth(request.http, currentMonth);

      if (!monthRes)
      {
        return errorResponse(monthRes.error());
      }

      auto const deletedRes = requestedFlag(request.http, "includeDeleted");

      if (!deletedRes)
      {
        return errorResponse(deletedRes.error());
      }

      auto const res =
        context.database.exclusive([&](SQLite::Database& connection)
                                   { return ExpenseStore{connection}.list(*monthRes, currentMonth, *deletedRes); });

      if (!res)
      {
        return errorResponse(res.error());
      }

      return jsonResponse(crow::status::OK,
                          glz::obj{
                            "epoch",
                            res->optEpoch,
                            "month",
                            formatMonth(*monthRes),
                            "expenses",
                            expenseReplies(res->rows, context.members),
                          });
    }

    // The words of q, which is one line in percent-encoded UTF-8 with single spaces
    // between them. Bytes that are no text are found nowhere.
    Result<std::vector<std::string>> requestedWords(crow::request const& request)
    {
      constexpr std::size_t kMaxQuery = 256;
      auto const res = queryParameter(request, "q");

      if (!res)
      {
        return std::unexpected{res.error()};
      }

      auto text = std::string{};

      for (auto rest = res->value_or(""); !rest.empty();)
      {
        if (rest.front() != '%')
        {
          text += rest.front();
          rest.remove_prefix(1);
          continue;
        }

        std::uint8_t byte = 0;
        auto const digits = rest.substr(1, 2);
        auto const [end, ec] = std::from_chars(digits.data(), digits.data() + digits.size(), byte, 16);

        if (ec != std::errc{} || digits.size() != 2 || end != digits.data() + digits.size() || byte < 0x20U)
        {
          return makeError(Error::Code::InvalidInput, "q is not one line of percent-encoded text");
        }

        text += static_cast<char>(byte);
        rest.remove_prefix(3);
      }

      if (text.size() > kMaxQuery)
      {
        return makeError(Error::Code::InvalidInput, std::format("q is longer than {} bytes", kMaxQuery));
      }

      if (!glz::validate_utf8(text.data(), text.size()))
      {
        return makeError(Error::Code::InvalidInput, "q is not UTF-8");
      }

      auto words = std::vector<std::string>{};

      for (auto const part : std::views::split(text, ' '))
      {
        if (!part.empty())
        {
          words.emplace_back(std::string_view{part});
        }
      }

      if (words.empty())
      {
        return makeError(Error::Code::InvalidInput, "q names nothing to search for");
      }

      return words;
    }

    crow::response searchExpenses(MemberRequest const& request)
    {
      auto const& context = request.context;
      auto const wordsRes = requestedWords(request.http);

      if (!wordsRes)
      {
        return errorResponse(wordsRes.error());
      }

      auto const res = context.database.exclusive(
        [&](SQLite::Database& connection)
        { return ExpenseStore{connection}.search(*wordsRes, context.calendar.localMonth(now())); });

      if (!res)
      {
        return errorResponse(res.error());
      }

      return jsonResponse(crow::status::OK,
                          glz::obj{
                            "epoch",
                            res->epoch,
                            "count",
                            res->count,
                            "amount",
                            res->amount,
                            "expenses",
                            expenseReplies(res->expenses, context.members),
                          });
    }

    crow::response listMemories(MemberRequest const& request)
    {
      auto const res = request.context.database.exclusive(
        [&](SQLite::Database& connection)
        { return MemoryStore{connection}.list(request.context.calendar.localDate(now())); });
      return res ? jsonResponse(crow::status::OK, *res) : errorResponse(res.error());
    }

    template<typename Content, typename Operation, typename Find>
    crow::response writeMemory(WriteRequest const& request,
                               Result<Content> const& contentRes,
                               Operation const& operation,
                               Find const& find)
    {
      return answerWrite<MemoryStore>(
        request,
        contentRes,
        operation,
        [](auto const& stored) { return jsonResponse(crow::status::OK, stored); },
        [&](MemoryStore const& store)
        {
          // The write checked the epoch before the version, and we still hold the connection.
          return find(store).transform([&](auto current)
                                       { return glz::obj{"epoch", request.epoch, "current", std::move(current)}; });
        });
    }

    crow::response putMemory(WriteRequest const& request, std::string const& month)
    {
      return writeMemory(request,
                         parseMonthMemory(month, request.http.body),
                         &MemoryStore::putMonth,
                         [&](MemoryStore const& store) { return store.findMonth(month); });
    }

    crow::response changeEvent(WriteRequest const& request, std::string const& id)
    {
      auto const find = [&](MemoryStore const& store) { return store.findEvent(id); };

      if (request.http.method == crow::HTTPMethod::Put)
      {
        return writeMemory(request, parseLifeEvent(id, request.http.body), &MemoryStore::putEvent, find);
      }

      auto const versionRes = requestedInteger(request.http, "version");

      if (!isCanonicalUuid(id) || !versionRes || *versionRes <= 0 || *versionRes >= kMaxExactInteger)
      {
        return errorResponse(Error{.code = Error::Code::InvalidInput, .message = "expected an event UUID and version"});
      }

      return writeMemory(
        request,
        versionRes,
        [&](MemoryStore& store, std::int64_t const expected, Writer const& writer)
        { return store.removeEvent(id, expected, writer); },
        find);
    }

    crow::response listEventExpenses(MemberRequest const& request, std::string const& id)
    {
      if (!isCanonicalUuid(id))
      {
        return errorResponse(Error{.code = Error::Code::InvalidInput, .message = "expected an event UUID"});
      }

      auto const res = request.context.database.exclusive(
        [&](SQLite::Database& connection)
        { return ExpenseStore{connection}.listEvent(id, request.context.calendar.localMonth(now())); });
      return res ? jsonResponse(
                     crow::status::OK,
                     glz::obj{"epoch", res->optEpoch, "expenses", expenseReplies(res->rows, request.context.members)})
                 : errorResponse(res.error());
    }

    crow::response assignEvent(WriteRequest const& request)
    {
      return withWriter<ExpenseStore>(request,
                                      parseEventAssignment(request.http.body),
                                      [](ExpenseStore& store, EventAssignment const& batch, Writer const& writer)
                                      {
                                        auto const res = store.assignEvent(batch, writer);
                                        return res ? jsonResponse(crow::status::OK, glz::obj{"count", *res})
                                                   : errorResponse(res.error());
                                      });
    }

    crow::response listAudit(MemberRequest const& request)
    {
      auto const beforeRes = integerParameter(request.http, "before");
      auto const recordingRes = requestedFlag(request.http, "includeRecording");

      if (!beforeRes || !recordingRes)
      {
        return errorResponse(beforeRes ? recordingRes.error() : beforeRes.error());
      }

      auto const res = request.context.database.exclusive(
        [&](SQLite::Database& connection) { return readAuditPage(connection, *beforeRes, *recordingRes); });

      if (!res)
      {
        return errorResponse(res.error());
      }

      auto const entries =
        res->entries | std::views::transform(
                         [&](AuditEntry const& entry)
                         {
                           auto const toJson = [](std::string const& text) { return glz::raw_json_view{text}; };
                           return AuditReply{
                             .id = entry.id,
                             .at = entry.at,
                             .actor = entry.actor,
                             .actorName = displayName(entry.actor, request.context.members),
                             .command = entry.command,
                             .entityId = entry.entityId,
                             .optBefore = entry.optBefore.transform(toJson),
                             .optAfter = entry.optAfter.transform(toJson),
                           };
                         });

      return jsonResponse(
        crow::status::OK, glz::obj{"epoch", res->optEpoch, "entries", entries, "hasOlder", res->hasOlder});
    }

    crow::response ledgerResponse(std::int32_t const status,
                                  Calendar const& calendar,
                                  std::chrono::year_month_day const today,
                                  Result<LedgerState> const& res)
    {
      if (!res)
      {
        return errorResponse(res.error());
      }

      auto const name = ledgerStatusName(res->status);

      if (!res->optStartMonth)
      {
        return jsonResponse(status, glz::obj{"status", name, "timeZone", calendar.timeZoneName()});
      }

      return jsonResponse(status,
                          glz::obj{
                            "status",
                            name,
                            "startMonth",
                            formatMonth(*res->optStartMonth),
                            "epoch",
                            res->optEpoch,
                            "lastAuditId",
                            std::to_string(res->lastAuditId),
                            "serverLedgerDay",
                            formatDate(today),
                            "baseCurrency",
                            currencyName(res->baseCurrency),
                            "timeZone",
                            calendar.timeZoneName(),
                          });
    }

    crow::response readLedger(MemberRequest const& request)
    {
      auto const& context = request.context;
      return context.database.exclusive(
        [&](SQLite::Database& connection)
        {
          auto const today = context.calendar.localDate(now());
          return ledgerResponse(
            crow::status::OK, context.calendar, today, LedgerStore{connection}.read(today.year() / today.month()));
        });
    }

    // The only write without an epoch, which it is about to give the ledger.
    crow::response setUpLedger(MemberRequest const& request)
    {
      auto const& context = request.context;
      auto const setupRes = checkWriteHeaders(request).and_then([&] { return parseLedgerSetup(request.http.body); });

      if (!setupRes)
      {
        return errorResponse(setupRes.error());
      }

      return context.database.exclusive(
        [&](SQLite::Database& connection)
        {
          auto const requestedAt = now();
          auto const today = context.calendar.localDate(requestedAt);
          return ledgerResponse(crow::status::CREATED,
                                context.calendar,
                                today,
                                LedgerStore{connection}.setup(
                                  {
                                    .startMonth = setupRes->startMonth,
                                    .initialBudget = setupRes->initialBudget,
                                    .actor = request.member.email,
                                    .requestedAt = requestedAt,
                                    .baseCurrency = setupRes->baseCurrency,
                                  },
                                  today.year() / today.month()));
        });
    }

    crow::response readRate(MemberRequest const& request)
    {
      auto const& context = request.context;
      auto const dateRes = queryParameter(request.http, "date");

      if (!dateRes)
      {
        return errorResponse(dateRes.error());
      }

      auto const optDay = parseDate(dateRes->value_or(""));
      auto const today = context.calendar.localDate(now());

      if (!optDay)
      {
        return errorResponse({.code = Error::Code::InvalidInput, .message = "date must be YYYY-MM-DD"});
      }

      auto const codeRes = queryParameter(request.http, "currency");

      if (!codeRes)
      {
        return errorResponse(codeRes.error());
      }

      auto const ledgerRes = ledgerState(context);

      if (!ledgerRes)
      {
        return errorResponse(ledgerRes.error());
      }

      auto const optFrom = parseCurrency(codeRes->value_or(""));

      if (!optFrom || (ledgerRes->optEpoch && *optFrom == ledgerRes->baseCurrency))
      {
        return errorResponse({.code = Error::Code::InvalidInput, .message = "expected a supported foreign currency"});
      }

      if (auto const res = requireEntryDate(*ledgerRes, *optDay, today, "date"); !res)
      {
        return errorResponse(res.error());
      }

      auto const rateRes = findRate(context, {.from = *optFrom, .to = ledgerRes->baseCurrency}, *optDay);

      if (!rateRes)
      {
        return errorResponse(rateRes.error());
      }

      return jsonResponse(crow::status::OK,
                          glz::obj{
                            "baseCurrency",
                            currencyName(ledgerRes->baseCurrency),
                            "rateMicro",
                            rateRes->micro,
                            "rateDate",
                            formatDate(rateRes->date),
                          });
    }

    auto budgetReply(BudgetChanges const& budget, Members const& members)
    {
      auto const withName = [&](BudgetChange const& change)
      { return glz::merge{BudgetChange{change}, glz::obj_copy{"setByName", displayName(change.setBy, members)}}; };
      auto changes = budget.changes | std::views::transform(withName) | std::ranges::to<std::vector>();
      return glz::obj_copy<std::string_view, std::int64_t, std::string_view, decltype(changes)>{
        "revision",
        budget.revision,
        "changes",
        std::move(changes),
      };
    }

    crow::response readBudget(MemberRequest const& request)
    {
      auto optEpoch = std::optional<std::string>{};

      if (request.http.headers.contains(kEpochHeader))
      {
        auto epochRes = requestedEpoch(request.http);

        if (!epochRes)
        {
          return errorResponse(epochRes.error());
        }

        optEpoch = std::move(*epochRes);
      }

      auto const res = request.context.database.exclusive([&](SQLite::Database& connection)
                                                          { return BudgetStore{connection}.read(optEpoch); });
      return res ? jsonResponse(crow::status::OK, budgetReply(*res, request.context.members))
                 : errorResponse(res.error());
    }

    auto currentBudget(BudgetStore const& store, Members const& members)
    {
      return store.read().transform([&](BudgetChanges const& budget) { return budgetReply(budget, members); });
    }

    crow::response previewBudget(WriteRequest const& request)
    {
      return answerWrite<BudgetStore>(
        request,
        parseBudgetPreview(request.http.body),
        [](BudgetStore const& store, BudgetEdit const& edit, Writer const& writer)
        { return store.preview(edit, writer.epoch, writer.currentMonth()); },
        [](BudgetPreview const& preview)
        {
          return jsonResponse(crow::status::OK,
                              glz::obj{
                                "asOfMonth",
                                formatMonth(preview.asOfMonth),
                                "affectedFrom",
                                formatMonth(preview.affectedFrom),
                                "affectedUntil",
                                preview.optAffectedUntil.transform(formatMonth),
                                "deltaBase",
                                preview.deltaBase,
                                "deltaRemainingAsOf",
                                preview.deltaRemainingAsOf,
                              });
        },
        [&](BudgetStore const& store) { return currentBudget(store, request.context.members); });
    }

    Result<BudgetPut> requestedBudgetDeletion(crow::request const& request, std::chrono::year_month const month)
    {
      auto const revisionRes = requestedInteger(request, "expectedRevision");

      if (!revisionRes)
      {
        return std::unexpected{revisionRes.error()};
      }

      auto const asOfRes = queryParameter(request, "expectedAsOfMonth");

      if (!asOfRes)
      {
        return std::unexpected{asOfRes.error()};
      }

      auto const optAsOf = parseMonth(asOfRes->value_or(""));

      if (!optAsOf)
      {
        return makeError(Error::Code::InvalidInput, "expectedAsOfMonth must be YYYY-MM");
      }

      return BudgetPut{.edit = {.month = month, .expectedRevision = *revisionRes}, .expectedAsOfMonth = *optAsOf};
    }

    crow::response changeBudget(WriteRequest const& request, std::string const& month)
    {
      auto const optMonth = parseMonth(month);

      if (!optMonth)
      {
        return errorResponse({.code = Error::Code::InvalidInput, .message = "the month must be YYYY-MM"});
      }

      auto const contentRes = request.http.method == crow::HTTPMethod::Delete
                                ? requestedBudgetDeletion(request.http, *optMonth)
                                : parseBudgetPut(*optMonth, request.http.body);

      return answerWrite<BudgetStore>(
        request,
        contentRes,
        [&](BudgetStore& store, BudgetPut const& put, Writer const& writer)
        {
          return store.apply(
            put.edit, put.expectedAsOfMonth, writer, [&] { return request.context.calendar.localMonth(now()); });
        },
        [&](BudgetChanges const& budget)
        { return jsonResponse(crow::status::OK, budgetReply(budget, request.context.members)); },
        [&](BudgetStore const& store) { return currentBudget(store, request.context.members); });
    }

    AdjustmentReply adjustmentReply(Adjustment const& adjustment, Members const& members)
    {
      return {
        .id = adjustment.id,
        .requestId = adjustment.requestId,
        .amount = adjustment.content.amount,
        .reason = adjustment.content.reason,
        .madeOn = formatDate(adjustment.content.madeOn),
        .version = adjustment.version,
        .createdBy = adjustment.createdBy,
        .createdByName = displayName(adjustment.createdBy, members),
        .optDeletedAt = adjustment.optDeletedAt,
      };
    }

    crow::response listAdjustments(MemberRequest const& request)
    {
      auto const& context = request.context;
      auto const currentMonth = context.calendar.localMonth(now());
      auto const monthRes = requestedMonth(request.http, currentMonth);

      if (!monthRes)
      {
        return errorResponse(monthRes.error());
      }

      auto const res = context.database.exclusive(
        [&](SQLite::Database& connection) { return AdjustmentStore{connection}.list(*monthRes, currentMonth); });

      if (!res)
      {
        return errorResponse(res.error());
      }

      auto const adjustments =
        res->rows | std::views::transform([&](Adjustment const& adjustment)
                                          { return adjustmentReply(adjustment, context.members); });

      return jsonResponse(
        crow::status::OK,
        glz::obj{"epoch", res->optEpoch, "month", formatMonth(*monthRes), "adjustments", adjustments});
    }

    // find(store) reads the adjustment for a conflict.
    template<typename Content, typename Operation, typename Find>
    crow::response writeAdjustment(WriteRequest const& request,
                                   Result<Content> const& contentRes,
                                   Operation const& operation,
                                   Find const& find)
    {
      return answerWrite<AdjustmentStore>(
        request,
        contentRes,
        operation,
        [&](Adjustment const& adjustment)
        { return jsonResponse(crow::status::OK, adjustmentReply(adjustment, request.context.members)); },
        [&](AdjustmentStore const& store)
        {
          return find(store).transform(
            [&](Adjustment const& adjustment)
            { return glz::obj{"adjustment", adjustmentReply(adjustment, request.context.members)}; });
        });
    }

    crow::response createAdjustment(WriteRequest const& request)
    {
      auto const draftRes = parseAdjustmentDraft(request.http.body);
      return writeAdjustment(
        request,
        draftRes,
        [](AdjustmentStore& store, AdjustmentDraft const& draft, Writer const& writer)
        { return store.create(draft.requestId, draft.content, writer); },
        [&](AdjustmentStore const& store) { return store.findByRequest(draftRes->requestId); });
    }

    crow::response changeAdjustment(WriteRequest const& request, std::int64_t const id)
    {
      auto const find = [id](AdjustmentStore const& store) { return store.find(id); };

      if (request.http.method == crow::HTTPMethod::Delete)
      {
        return writeAdjustment(
          request,
          requestedInteger(request.http, "version"),
          [id](AdjustmentStore& store, std::int64_t const version, Writer const& writer)
          { return store.remove(id, version, writer); },
          find);
      }

      return writeAdjustment(
        request,
        parseAdjustmentUpdate(request.http.body),
        [id](AdjustmentStore& store, AdjustmentUpdate const& update, Writer const& writer)
        { return store.update(id, update.version, update.content, writer); },
        find);
    }

    auto billReplies(std::vector<Bill> const& bills)
    {
      return bills | std::views::transform(
                       [](Bill const& bill)
                       {
                         auto const& [id, content, isRecorded] = bill;
                         return glz::obj{
                           "id",
                           id,
                           "categoryId",
                           content.categoryId,
                           "merchant",
                           content.merchant,
                           "amount",
                           content.optAmount,
                           "skippedMonth",
                           content.optSkippedMonth.transform(formatMonth),
                           "isRecorded",
                           isRecorded,
                         };
                       });
    }

    crow::response listBills(MemberRequest const& request)
    {
      auto const month = request.context.calendar.localMonth(now());
      auto const res = request.context.database.exclusive([month](SQLite::Database& connection)
                                                          { return BillStore{connection}.list(month); });
      return res ? jsonResponse(
                     crow::status::OK,
                     glz::obj{"epoch", res->optEpoch, "month", formatMonth(month), "bills", billReplies(res->rows)})
                 : errorResponse(res.error());
    }

    template<typename Content, typename Operation>
    crow::response writeBills(WriteRequest const& request,
                              Result<Content> const& contentRes,
                              Operation const& operation)
    {
      return withWriter<BillStore>(
        request,
        contentRes,
        [&](BillStore& store, Content const& content, Writer const& writer)
        {
          auto const res = std::invoke(operation, store, content, writer);
          return res ? jsonResponse(crow::status::OK,
                                    glz::obj{"month", formatMonth(writer.currentMonth()), "bills", billReplies(*res)})
                     : errorResponse(res.error());
        });
    }

    crow::response putBill(WriteRequest const& request)
    {
      return writeBills(request, parseBillPut(request.http.body), &BillStore::put);
    }

    crow::response removeBill(WriteRequest const& request, std::int64_t const id)
    {
      return writeBills(request, Result<std::int64_t>{id}, &BillStore::remove);
    }

    crow::response notStarted(std::chrono::year_month const startMonth, std::string const& epoch)
    {
      return jsonResponse(crow::status::OK,
                          glz::obj{
                            "epoch",
                            epoch,
                            "status",
                            ledgerStatusName(LedgerStatus::NotStarted),
                            "startMonth",
                            formatMonth(startMonth),
                          });
    }

    crow::response showTrend(MemberRequest const& request)
    {
      auto const currentMonth = request.context.calendar.localMonth(now());
      auto const res = request.context.database.exclusive([&](SQLite::Database& connection)
                                                          { return projectTrend(connection, currentMonth); });

      if (!res)
      {
        return errorResponse(res.error());
      }

      if (res->months.empty())
      {
        return notStarted(res->startMonth, res->epoch);
      }

      auto const months =
        res->months |
        std::views::transform(
          [](MonthSpending const& row)
          { return MonthSpendingReply{.month = formatMonth(row.month), .base = row.base, .spent = row.spent}; });

      return jsonResponse(
        crow::status::OK,
        glz::obj{"epoch", res->epoch, "status", ledgerStatusName(LedgerStatus::Active), "months", months});
    }

    crow::response summarize(MemberRequest const& request)
    {
      auto const currentMonth = request.context.calendar.localMonth(now());
      auto const monthRes = requestedMonth(request.http, currentMonth);

      if (!monthRes)
      {
        return errorResponse(monthRes.error());
      }

      auto const res = request.context.database.exclusive(
        [&](SQLite::Database& connection) { return projectBalance(connection, *monthRes, currentMonth); });

      if (!res)
      {
        return errorResponse(res.error());
      }

      if (!res->optBalance)
      {
        return notStarted(res->startMonth, res->epoch);
      }

      return jsonResponse(crow::status::OK,
                          glz::merge{
                            glz::obj{
                              "epoch",
                              res->epoch,
                              "status",
                              ledgerStatusName(LedgerStatus::Active),
                              "month",
                              formatMonth(*monthRes),
                            },
                            *res->optBalance,
                          });
    }

    crow::response listCategories(MemberRequest const& request)
    {
      auto const& calendar = request.context.calendar;
      auto const res = request.context.database.exclusive(
        [&](SQLite::Database& connection)
        {
          auto const instant = now();
          auto const currentMonth = calendar.localMonth(instant);
          return CatalogStore{connection}.catalog(
            calendar.monthStart(currentMonth - std::chrono::months{3}), calendar.monthStart(currentMonth), instant);
        });
      return res ? jsonResponse(crow::status::OK, *res) : errorResponse(res.error());
    }

    template<typename Content, typename Operation>
    crow::response writeCategory(WriteRequest const& request,
                                 std::int32_t const status,
                                 Result<Content> const& contentRes,
                                 Operation const& operation)
    {
      return answerWrite<CatalogStore>(
        request,
        contentRes,
        operation,
        [status](std::vector<Category> const& categories)
        { return jsonResponse(status, glz::obj{"categories", categories}); },
        [](CatalogStore const& store)
        {
          return store.categories().transform([](std::vector<Category> categories)
                                              { return glz::obj{"categories", std::move(categories)}; });
        });
    }

    crow::response createCategory(WriteRequest const& request)
    {
      return writeCategory(
        request, crow::status::CREATED, parseCategoryDraft(request.http.body), &CatalogStore::create);
    }

    crow::response updateCategory(WriteRequest const& request, std::int64_t const id)
    {
      return writeCategory(request,
                           crow::status::OK,
                           parseCategoryUpdate(request.http.body),
                           [id](CatalogStore& store, CategoryUpdate const& update, Writer const& writer)
                           { return store.update(id, update, writer); });
    }

    crow::response listMerchants(MemberRequest const& request)
    {
      auto const res = request.context.database.exclusive([](SQLite::Database& connection)
                                                          { return CatalogStore{connection}.merchants(); });
      return res ? jsonResponse(crow::status::OK, glz::obj{"epoch", res->optEpoch, "merchants", res->rows})
                 : errorResponse(res.error());
    }

    std::string_view contentTypeFor(std::filesystem::path const& path)
    {
      static constexpr auto kTypes = std::to_array<std::pair<std::string_view, std::string_view>>({
        {".html", "text/html; charset=utf-8"},
        {".js", "text/javascript; charset=utf-8"},
        {".css", "text/css; charset=utf-8"},
        {".json", "application/json"},
        {".webmanifest", "application/manifest+json"},
        {".svg", "image/svg+xml"},
        {".png", "image/png"},
        {".ico", "image/x-icon"},
      });
      auto const extension = path.extension().native();

      for (auto const& [suffix, type] : kTypes)
      {
        if (extension == suffix)
        {
          return type;
        }
      }

      return "application/octet-stream";
    }

    // Serves files below webRoot; absolute paths and any ".." segment are
    // refused.
    crow::response staticFile(std::filesystem::path const& webRoot, std::string_view const requestPath)
    {
      auto path = std::filesystem::path{};
      path.assign(std::filesystem::path::string_type{requestPath});
      auto const relative = path.lexically_normal();

      if (relative.is_absolute() || relative.empty())
      {
        return crow::response{crow::status::NOT_FOUND};
      }

      for (auto const& segment : relative)
      {
        if (segment == "..")
        {
          return crow::response{crow::status::NOT_FOUND};
        }
      }

      auto const fullPath = webRoot / relative;
      auto stream = std::ifstream{};
      stream.open(fullPath, std::ios::binary);

      auto ec = std::error_code{};

      if (!stream || !std::filesystem::is_regular_file(fullPath, ec))
      {
        return crow::response{crow::status::NOT_FOUND};
      }

      auto buffer = std::ostringstream{};
      buffer << stream.rdbuf();
      auto response = crow::response{crow::status::OK, buffer.str()};
      response.set_header("Content-Type", std::string{contentTypeFor(fullPath)});
      response.set_header("Cache-Control", "no-cache");
      return response;
    }

    // Startup readiness: index.html must be a regular file this process can
    // actually read. Uses non-throwing filesystem calls throughout.
    Result<> checkWebRoot(std::filesystem::path const& webRoot)
    {
      auto const indexPath = webRoot / "index.html";
      auto ec = std::error_code{};

      if (!std::filesystem::is_regular_file(indexPath, ec))
      {
        return makeError(Error::Code::InvalidInput,
                         std::format("web root has no readable index.html: {}{}",
                                     indexPath.native(),
                                     ec ? std::format(" ({})", ec.message()) : std::string{}));
      }

      auto stream = std::ifstream{indexPath, std::ios::binary};
      char byte = 0;

      if (!stream || !stream.read(&byte, 1))
      {
        return makeError(
          Error::Code::InvalidInput, std::format("web root index.html is not readable: {}", indexPath.native()));
      }

      return {};
    }

    // Waits for the Crow thread and turns an escaped exception into a failure
    // exit instead of silently discarding it.
    std::int32_t finish(std::future<void>& serving)
    {
      try
      {
        serving.get();
        return 0;
      }
      catch (std::exception const& exception)
      {
        logServer(std::format("server thread failed: {}", exception.what()));
        return 1;
      }
    }
  } // namespace

  std::int32_t runServer(ServerOptions const& options,
                         AccessKeyFetcher fetchKeys,
                         RateBook& rates,
                         std::function<void()> beforeCreate)
  {
    auto calendarRes = Calendar::create(options.timeZone);

    if (!calendarRes)
    {
      logServer(calendarRes.error().message);
      return 2;
    }

    auto const& calendar = *calendarRes;

    // Checked before the database is opened so a misconfigured web root
    // cannot create a ledger file as a side effect.
    if (auto const res = checkWebRoot(options.webRoot); !res)
    {
      logServer(res.error().message);
      return 1;
    }

    auto const membersRes = Members::load(options.membersPath);

    if (!membersRes)
    {
      logServer(membersRes.error().message);
      return 1;
    }

    auto const& members = *membersRes;

    auto databaseRes = Database::open(options.databasePath);

    if (!databaseRes)
    {
      logServer(databaseRes.error().message);
      return 1;
    }

    auto& database = **databaseRes;

    // Keys are fetched on first use, so startup never waits on the network.
    auto verifier =
      AccessVerifier{options.accessTeamDomain,
                     options.accessAudience,
                     [fetchKeys = std::move(fetchKeys)]
                     {
                       auto keysRes = fetchKeys();

                       if (keysRes)
                       {
                         logServer(std::format("Access key set loaded ({} keys)", keysRes->size()));
                       }
                       else
                       {
                         logServer(std::format("Access key set unavailable: {}", keysRes.error().message));
                       }

                       return keysRes;
                     }};

    auto app = crow::SimpleApp{};
    // Without Server, a normal keep-alive reply fits Asio's 16-buffer write.
    // Splitting off the body can cost a delayed ACK on each loopback request.
    app.server_name("");
    app.loglevel(crow::LogLevel::Warning);

    auto const context = HandlerContext{
      .verifier = verifier,
      .members = members,
      .publicOrigin = options.publicOrigin,
      .database = database,
      .calendar = calendar,
      .rates = rates,
    };

    CROW_ROUTE(app, "/api/me")(
      forMembers(context, [](MemberRequest const& request) { return jsonResponse(crow::status::OK, request.member); }));
    CROW_ROUTE(app, "/api/ledger")(forMembers(context, readLedger));
    CROW_ROUTE(app, "/api/ledger").methods(crow::HTTPMethod::Post)(forMembers(context, setUpLedger));
    CROW_ROUTE(app, "/api/audit")(forMembers(context, listAudit));
    CROW_ROUTE(app, "/api/summary")(forMembers(context, summarize));
    CROW_ROUTE(app, "/api/trend")(forMembers(context, showTrend));
    CROW_ROUTE(app, "/api/search")(forMembers(context, searchExpenses));
    CROW_ROUTE(app, "/api/exchange-rate")(forMembers(context, readRate));

    CROW_ROUTE(app, "/api/memories")(forMembers(context, listMemories));
    CROW_ROUTE(app, "/api/memories/<string>").methods(crow::HTTPMethod::Put)(forWriters(context, putMemory));
    CROW_ROUTE(app, "/api/events/<string>")
      .methods(crow::HTTPMethod::Put, crow::HTTPMethod::Delete)(forWriters(context, changeEvent));
    CROW_ROUTE(app, "/api/events/<string>/expenses")(forMembers(context, listEventExpenses));
    CROW_ROUTE(app, "/api/event-assignments").methods(crow::HTTPMethod::Post)(forWriters(context, assignEvent));

    CROW_ROUTE(app, "/api/categories")(forMembers(context, listCategories));
    CROW_ROUTE(app, "/api/categories").methods(crow::HTTPMethod::Post)(forWriters(context, createCategory));
    CROW_ROUTE(app, "/api/categories/<int>").methods(crow::HTTPMethod::Put)(forWriters(context, updateCategory));
    CROW_ROUTE(app, "/api/merchants")(forMembers(context, listMerchants));

    CROW_ROUTE(app, "/api/expenses")(forMembers(context, listExpenses));
    CROW_ROUTE(app, "/api/expenses")
      .methods(crow::HTTPMethod::Post)(forWriters(
        context, [&beforeCreate](WriteRequest const& request) { return createExpense(request, beforeCreate); }));
    CROW_ROUTE(app, "/api/expenses/<int>").methods(crow::HTTPMethod::Put)(forWriters(context, updateExpense));
    CROW_ROUTE(app, "/api/expenses/<int>").methods(crow::HTTPMethod::Delete)(forWriters(context, setExpenseDeleted));
    CROW_ROUTE(app, "/api/expenses/<int>/restore")
      .methods(crow::HTTPMethod::Post)(forWriters(context, setExpenseDeleted));
    CROW_ROUTE(app, "/api/expenses/by-request/<string>/abandon")
      .methods(crow::HTTPMethod::Post)(forWriters(context, abandonRequest));

    CROW_ROUTE(app, "/api/adjustments")(forMembers(context, listAdjustments));
    CROW_ROUTE(app, "/api/adjustments").methods(crow::HTTPMethod::Post)(forWriters(context, createAdjustment));
    CROW_ROUTE(app, "/api/adjustments/<int>")
      .methods(crow::HTTPMethod::Put, crow::HTTPMethod::Delete)(forWriters(context, changeAdjustment));

    CROW_ROUTE(app, "/api/bills")(forMembers(context, listBills));
    CROW_ROUTE(app, "/api/bills").methods(crow::HTTPMethod::Put)(forWriters(context, putBill));
    CROW_ROUTE(app, "/api/bills/<int>").methods(crow::HTTPMethod::Delete)(forWriters(context, removeBill));

    CROW_ROUTE(app, "/api/budget-changes")(forMembers(context, readBudget));
    CROW_ROUTE(app, "/api/budget-changes/preview").methods(crow::HTTPMethod::Post)(forWriters(context, previewBudget));

    // The preview is a route of its own, used only with POST; this one would
    // otherwise take it for a month.
    CROW_ROUTE(app, "/api/budget-changes/<string>")
      .methods(crow::HTTPMethod::Put, crow::HTTPMethod::Delete)(
        [changeMonth = forWriters(context, changeBudget)](crow::request const& request, std::string const& month)
        { return month == "preview" ? methodNotAllowed() : changeMonth(request, month); });

    CROW_ROUTE(app, "/")
    ([&options] { return staticFile(options.webRoot, "index.html"); });

    // Everything no route matched. Crow presets 404, or 405 for a known route
    // used with another method. API errors keep the JSON envelope and
    // no-store; other GETs are static files.
    CROW_CATCHALL_ROUTE(app)
    (
      [&options](crow::request const& request, crow::response& response)
      {
        if (auto const path = std::string_view{request.url}; path.starts_with("/api/"))
        {
          response = response.code == crow::status::METHOD_NOT_ALLOWED
                       ? methodNotAllowed()
                       : errorResponse({.code = Error::Code::NotFound, .message = "no such API endpoint"});
        }
        else if (request.method == crow::HTTPMethod::Get)
        {
          response = staticFile(options.webRoot, path.substr(1));
        }
      });

    // Crow reserves one thread and counts idle keep-alives when assigning connections.
    // Allow a blocked lookup, an idle connection and another request on separate workers.
    constexpr std::uint32_t kConcurrency = 4;
    app.bindaddr(kLoopback).port(options.port).concurrency(kConcurrency);

    // Crow reports a failed bind by returning from run() without throwing,
    // so readiness is decided by is_bound(), never by run() returning.
    auto serving = app.run_async();
    auto const startStatus = app.wait_for_server_start(kStartupTimeout);

    if (!app.is_bound())
    {
      app.stop();
      std::ignore = finish(serving);
      logServer(std::format("cannot listen on {}:{}{}",
                            kLoopback,
                            options.port,
                            startStatus == std::cv_status::timeout ? " (startup timed out)" : ""));
      return 1;
    }

    // The health port opens only after the application port is serving, so
    // a healthy /healthz always implies a bound application listener.
    auto healthRes = HealthListener::start(options.healthPort, database);

    if (!healthRes)
    {
      app.stop();
      std::ignore = finish(serving);
      logServer(healthRes.error().message);
      return 1;
    }

    logServer(std::format("listening on {}:{} (health {}:{}, time zone {})",
                          kLoopback,
                          options.port,
                          kLoopback,
                          options.healthPort,
                          calendar.timeZoneName()));

    // Returns when Crow's signal handler stops the server (SIGINT/SIGTERM).
    return finish(serving);
  }
} // namespace nest::server
