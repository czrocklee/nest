// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/ExpenseStore.h>

#include "AuditLog.h"
#include "Sha256.h"
#include "SqliteError.h"
#include "SqliteValue.h"
#include <nest/BillStore.h>
#include <nest/Calendar.h>
#include <nest/Currency.h>
#include <nest/Error.h>
#include <nest/LedgerStore.h>
#include <nest/detail/Json.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <SQLiteCpp/VariadicBind.h>
#include <glaze/core/common.hpp>
#include <glaze/forward.hpp>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <expected>
#include <format>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

namespace nest
{
  struct ExpenseRecord final
  {
    std::string requestId{};
    std::int64_t amount = 0;
    std::string currency{};
    std::optional<std::int64_t> optOriginalAmount{};
    std::optional<std::int64_t> optRateMicro{};
    std::optional<std::string> optRateDate{};
    std::int64_t categoryId = 0;
    std::optional<std::string> optMerchant{};
    std::string note{};
    std::string spentOn{};
    std::int64_t version = 0;
    std::optional<std::string> optDeletedAt{};
    std::optional<std::string> optEventId{};
  };

  constexpr auto kExpenseRecordFields = glz::object(&ExpenseRecord::requestId,
                                                    &ExpenseRecord::amount,
                                                    &ExpenseRecord::currency,
                                                    "originalAmount",
                                                    &ExpenseRecord::optOriginalAmount,
                                                    "rateMicro",
                                                    &ExpenseRecord::optRateMicro,
                                                    "rateDate",
                                                    &ExpenseRecord::optRateDate,
                                                    &ExpenseRecord::categoryId,
                                                    "merchant",
                                                    &ExpenseRecord::optMerchant,
                                                    &ExpenseRecord::note,
                                                    &ExpenseRecord::spentOn,
                                                    &ExpenseRecord::version,
                                                    "deletedAt",
                                                    &ExpenseRecord::optDeletedAt,
                                                    "eventId",
                                                    &ExpenseRecord::optEventId);
} // namespace nest

template<>
struct glz::meta<nest::ExpenseRecord> final : nest::detail::JsonMeta<nest::kExpenseRecordFields>
{};

namespace nest
{
  struct AbandonedRequestRecord final
  {
    std::string requestId{};
  };

  namespace
  {
    constexpr auto kSelectExpense =
      "SELECT id, request_id, amount, currency, original_amount, rate_micro, rate_date, category_id, merchant, note, "
      "spent_on, version, created_by, created_at, deleted_at, event_id";

    // Bind the same values to SQLite that the audit log records.
    ExpenseRecord recordOf(Expense const& expense)
    {
      auto const& optConversion = expense.optConversion;
      return {
        .requestId = expense.requestId,
        .amount = expense.amount,
        .currency = std::string{currencyName(expense.currency)},
        .optOriginalAmount = optConversion.transform([](Conversion const& it) { return it.originalAmount; }),
        .optRateMicro = optConversion.transform([](Conversion const& it) { return it.rate.micro; }),
        .optRateDate = optConversion.transform([](Conversion const& it) { return formatDate(it.rate.date); }),
        .categoryId = expense.categoryId,
        .optMerchant = expense.optMerchant,
        .note = expense.note,
        .spentOn = expense.spentOn,
        .version = expense.version,
        .optDeletedAt = expense.optDeletedAt,
        .optEventId = expense.optEventId,
      };
    }

    // What a request ID stands for: canonical form v1 of design §7.3, each
    // field as "<bytes>:<text>,". Stored hashes depend on every byte of it, so
    // it is spelled out here rather than left to a serializer, and must never
    // change once real entries exist.
    std::string canonicalRequest(ExpenseDraft const& draft, std::string const& actor, std::string const& spentOn)
    {
      auto text = std::string{};

      auto const append = [&](std::string_view const field) { text += std::format("{}:{},", field.size(), field); };
      append("nest.expense.v1");
      append(actor);
      append(currencyName(draft.currency));
      append(std::to_string(draft.amount));
      append(std::to_string(draft.categoryId));
      append(draft.optMerchant.value_or("")); // a merchant is never empty
      append(draft.note);
      append(spentOn);

      if (draft.optBillId)
      {
        append(std::to_string(*draft.optBillId));
      }

      if (draft.optEventId)
      {
        append("eventId");
        append(*draft.optEventId);
      }

      return text;
    }

    // For LIKE: the word anywhere in a text, with nothing in it standing for more.
    std::string patternOf(std::string_view const word)
    {
      auto pattern = std::string{"%"};

      for (auto const character : word)
      {
        if (character == '%' || character == '_' || character == '\\')
        {
          pattern += '\\';
        }

        pattern += character;
      }

      pattern += '%';
      return pattern;
    }

    // INSERT and UPDATE take the same columns from amount through event_id.
    std::int32_t bindContent(SQLite::Statement& statement, ExpenseRecord const& record)
    {
      std::int32_t index = 0;
      statement.bind(++index, record.amount);
      statement.bind(++index, record.currency);
      detail::bindOptional(statement, ++index, record.optOriginalAmount);
      detail::bindOptional(statement, ++index, record.optRateMicro);
      detail::bindOptional(statement, ++index, record.optRateDate);
      statement.bind(++index, record.categoryId);
      detail::bindOptional(statement, ++index, record.optMerchant);
      statement.bind(++index, record.note);
      statement.bind(++index, record.spentOn);
      detail::bindOptional(statement, ++index, record.optEventId);
      return index;
    }

    std::unexpected<Error> invalidExpense(SQLite::Statement const& query, std::string_view const reason)
    {
      return makeError(Error::Code::Storage, std::format("expense {}: {}", query.getColumn("id").getInt64(), reason));
    }

    Result<ExchangeRate> readRate(SQLite::Statement const& query, std::string_view const spentOn)
    {
      auto const optDay = parseDate(spentOn);

      if (!optDay)
      {
        return invalidExpense(query, "spent_on is not a valid date");
      }

      auto const optDate = parseDate(query.getColumn("rate_date").getString());

      if (!optDate)
      {
        return invalidExpense(query, "rate_date is not a valid date");
      }

      auto const rate = ExchangeRate{.micro = query.getColumn("rate_micro").getInt64(), .date = *optDate};

      if (!rate.isUsableOn(*optDay))
      {
        return invalidExpense(query, "stored exchange rate is out of range");
      }

      return rate;
    }

    Result<Expense> readExpense(SQLite::Statement const& query)
    {
      auto const optCurrency = parseCurrency(query.getColumn("currency").getString());

      if (!optCurrency)
      {
        return invalidExpense(query, "currency is not a supported currency");
      }

      auto spentOn = query.getColumn("spent_on").getString();
      auto optConversion = std::optional<Conversion>{};

      if (auto const optAmount = detail::optionalInteger(query.getColumn("original_amount")))
      {
        auto const rateRes = readRate(query, spentOn);

        if (!rateRes)
        {
          return std::unexpected{rateRes.error()};
        }

        optConversion = Conversion{.originalAmount = *optAmount, .rate = *rateRes};
      }

      return Expense{
        .id = query.getColumn("id").getInt64(),
        .requestId = query.getColumn("request_id").getString(),
        .amount = query.getColumn("amount").getInt64(),
        .currency = *optCurrency,
        .optConversion = optConversion,
        .categoryId = query.getColumn("category_id").getInt64(),
        .optMerchant = detail::optionalText(query.getColumn("merchant")),
        .note = query.getColumn("note").getString(),
        .spentOn = std::move(spentOn),
        .version = query.getColumn("version").getInt64(),
        .createdBy = query.getColumn("created_by").getString(),
        .createdAt = query.getColumn("created_at").getString(),
        .optDeletedAt = detail::optionalText(query.getColumn("deleted_at")),
        .optEventId = detail::optionalText(query.getColumn("event_id")),
      };
    }

    Result<std::optional<Expense>> readOptionalExpense(SQLite::Statement& query)
    {
      if (!query.executeStep())
      {
        return std::nullopt;
      }

      return readExpense(query);
    }

    Result<LedgerList<Expense>> readExpenses(SQLite::Statement& query, std::string epoch)
    {
      auto expenses = LedgerList<Expense>{.optEpoch = std::move(epoch)};

      while (query.executeStep())
      {
        auto expenseRes = readExpense(query);

        if (!expenseRes)
        {
          return std::unexpected{expenseRes.error()};
        }

        expenses.rows.push_back(std::move(*expenseRes));
      }

      return expenses;
    }

    // An abandonment by this actor stops a creation but confirms a repeated abandonment.
    Result<bool> wasAbandoned(SQLite::Database const& connection,
                              std::string const& requestId,
                              std::string const& actor)
    {
      auto query = SQLite::Statement{connection, "SELECT actor FROM abandoned_request WHERE request_id = ?"};
      query.bind(1, requestId);

      if (!query.executeStep())
      {
        return false;
      }

      if (query.getColumn(0).getString() != actor)
      {
        return makeError(Error::Code::RequestIdConflict, "this requestId was already used by another member");
      }

      return true;
    }

    SQLite::Statement byRequest(SQLite::Database const& connection, std::string const& requestId)
    {
      auto query =
        SQLite::Statement{connection, std::string{kSelectExpense} + ", request_hash FROM expense WHERE request_id = ?"};
      query.bind(1, requestId);
      return query;
    }

    Result<std::optional<Expense>> findStored(SQLite::Database const& connection, std::string const& requestId)
    {
      auto query = byRequest(connection, requestId);
      return readOptionalExpense(query);
    }

    bool canKeepConversion(Expense const& before, ExpenseUpdate const& update)
    {
      return before.optConversion && update.currency == before.currency &&
             update.amount == before.optConversion->originalAmount && formatDate(update.spentOn) == before.spentOn;
    }

    bool isValidAmount(std::int64_t const amount, std::int64_t const limit) noexcept
    {
      return amount != 0 && amount >= -limit && amount <= limit;
    }

    template<typename Content>
    Result<> price(Expense& expense,
                   Content const& fields,
                   Currency const base,
                   Result<std::optional<ExchangeRate>> const& rateRes)
    {
      auto const pair = CurrencyPair{.from = fields.currency, .to = base};
      auto const amount = fields.amount;

      if (!isValidAmount(amount, maxEnteredAmount(pair.from, pair.to)))
      {
        return makeError(Error::Code::InvalidInput, "amount is outside the allowed range");
      }

      expense.currency = pair.from;

      if (pair.from == pair.to)
      {
        expense.amount = amount;
        expense.optConversion.reset();
        return {};
      }

      if (!rateRes)
      {
        return std::unexpected{rateRes.error()};
      }

      auto const& optRate = *rateRes;

      if (!optRate || !optRate->isUsableOn(fields.spentOn))
      {
        return makeError(Error::Code::Unavailable, "no exchange rate is available");
      }

      expense.amount = convertAmount(amount, *optRate, pair);
      expense.optConversion = Conversion{.originalAmount = amount, .rate = *optRate};

      if (!isValidAmount(expense.amount, kMaxExpenseAmount))
      {
        return makeError(Error::Code::InvalidInput, "converted amount is outside the allowed range");
      }

      return {};
    }

    Result<> requireEvent(SQLite::Database const& connection, std::string const& eventId)
    {
      auto query = SQLite::Statement{connection, "SELECT 1 FROM life_event WHERE id = ? AND deleted_at IS NULL"};
      query.bind(1, eventId);
      return query.executeStep() ? Result<>{} : makeError(Error::Code::InvalidInput, "eventId names no active event");
    }

    template<typename Content>
    Result<> checkContent(SQLite::Database& connection,
                          LedgerState const& state,
                          Writer const& writer,
                          Content const& content)
    {
      if (auto const res = requireEntryDate(state, content.spentOn, writer.today, "spentOn"); !res)
      {
        return res;
      }

      if (auto const res = detail::requireCategory(connection, content.categoryId); !res)
      {
        return res;
      }

      return content.optEventId ? requireEvent(connection, *content.optEventId) : Result<>{};
    }

    Result<std::optional<Expense>> findById(SQLite::Database const& connection, std::int64_t const id)
    {
      auto query = SQLite::Statement{connection, std::string{kSelectExpense} + " FROM expense WHERE id = ?"};
      query.bind(1, id);
      return readOptionalExpense(query);
    }

    struct Replacement final
    {
      ExpenseUpdate const& fields;
      Result<std::optional<ExchangeRate>> const& rateRes;
    };

    enum class Deletion : std::uint8_t
    {
      Delete,
      Restore,
    };

    Result<Expense> change(SQLite::Database& connection,
                           Writer const& writer,
                           std::int64_t const id,
                           std::int64_t const version,
                           std::variant<Replacement, Deletion> const& operation)
    {
      auto transaction = detail::LedgerWrite{connection, writer.actor, writer.writtenAt};
      auto const stateRes = LedgerStore{connection}.read(writer);

      if (!stateRes)
      {
        return std::unexpected{stateRes.error()};
      }

      if (auto const res = requireStarted(*stateRes); !res)
      {
        return std::unexpected{res.error()};
      }

      auto expenseRes = findById(connection, id);

      if (!expenseRes)
      {
        return std::unexpected{expenseRes.error()};
      }

      auto& optExpense = *expenseRes;

      if (!optExpense)
      {
        return makeError(Error::Code::NotFound, "no such entry");
      }

      auto& expense = *optExpense;
      auto const* const replacement = std::get_if<Replacement>(&operation);
      auto const restore = replacement == nullptr && std::get<Deletion>(operation) == Deletion::Restore;

      if (expense.version != version || expense.optDeletedAt.has_value() != restore)
      {
        return makeError(Error::Code::VersionConflict, "the entry has changed since it was read");
      }

      auto before = recordOf(expense);
      auto const at = formatTimestamp(writer.writtenAt);
      auto const* command = "expense.update";

      if (replacement != nullptr)
      {
        auto const& fields = replacement->fields;

        if (auto const res = checkContent(connection, *stateRes, writer, fields); !res)
        {
          return std::unexpected{res.error()};
        }

        if (!canKeepConversion(expense, fields))
        {
          if (auto const res = price(expense, fields, stateRes->baseCurrency, replacement->rateRes); !res)
          {
            return std::unexpected{res.error()};
          }
        }

        expense.categoryId = fields.categoryId;
        expense.optMerchant = fields.optMerchant;
        expense.note = fields.note;
        expense.spentOn = formatDate(fields.spentOn);
        expense.optEventId = fields.optEventId;
      }
      else
      {
        command = restore ? "expense.restore" : "expense.delete";
        expense.optDeletedAt = restore ? std::nullopt : std::optional{at};
      }

      ++expense.version;

      auto update = SQLite::Statement{
        connection,
        "UPDATE expense SET amount = ?, currency = ?, original_amount = ?, rate_micro = ?, rate_date = ?, "
        "category_id = ?, merchant = ?, note = ?, spent_on = ?, event_id = ?, version = ?, deleted_at = ?, "
        "updated_by = ?, updated_at = ? WHERE id = ?"};
      auto after = recordOf(expense);
      auto index = bindContent(update, after);
      update.bind(++index, after.version);
      detail::bindOptional(update, ++index, after.optDeletedAt);
      update.bind(++index, writer.actor);
      update.bind(++index, at);
      update.bind(++index, id);
      update.exec();

      auto const audit = detail::AuditRecord<ExpenseRecord>{
        .command = command,
        .entityId = std::to_string(id),
        .optBefore = std::move(before),
        .optAfter = std::move(after),
      };
      return transaction.commit(audit, std::move(expense));
    }
  } // namespace

  ExpenseStore::ExpenseStore(SQLite::Database& connection) noexcept
    : _connection{connection}
  {
  }

  Result<ExpenseCreation> ExpenseStore::create(ExpenseDraft const& draft,
                                               Writer const& writer,
                                               Result<std::optional<ExchangeRate>> const& rateRes)
  {
    auto const spentOn = formatDate(draft.spentOn);
    auto const hashRes = detail::sha256Hex(canonicalRequest(draft, writer.actor, spentOn));

    if (!hashRes)
    {
      return std::unexpected{hashRes.error()};
    }

    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.writtenAt};
      auto const stateRes = LedgerStore{_connection}.read(writer);

      if (!stateRes)
      {
        return std::unexpected{stateRes.error()};
      }

      auto const abandonedRes = wasAbandoned(_connection, draft.requestId, writer.actor);

      if (!abandonedRes)
      {
        return std::unexpected{abandonedRes.error()};
      }

      if (*abandonedRes)
      {
        return makeError(Error::Code::RequestAbandoned, "this entry was abandoned and can no longer be recorded");
      }

      if (auto stored = byRequest(_connection, draft.requestId); stored.executeStep())
      {
        if (stored.getColumn("request_hash").getString() != *hashRes)
        {
          return makeError(Error::Code::RequestIdConflict, "this requestId was already used for a different entry");
        }

        return readExpense(stored).transform(
          [](Expense expense) { return ExpenseCreation{.expense = std::move(expense), .isReplay = true}; });
      }

      if (auto const res = checkContent(_connection, *stateRes, writer, draft); !res)
      {
        return std::unexpected{res.error()};
      }

      // The reminder may have changed, or been paid on another device. Check
      // after replay and in the same transaction as the payment.
      if (draft.optBillId)
      {
        if (draft.currency != stateRes->baseCurrency)
        {
          return makeError(Error::Code::InvalidInput, "bill payments must use the ledger currency");
        }

        auto const month = draft.spentOn.year() / draft.spentOn.month();
        auto const billRes = BillStore{_connection}.find(*draft.optBillId, month);

        if (!billRes)
        {
          return std::unexpected{billRes.error()};
        }

        auto const& bill = *billRes;

        if (!bill || bill->isRecorded || bill->content.optSkippedMonth == month ||
            bill->content.categoryId != draft.categoryId || bill->content.merchant != draft.optMerchant ||
            bill->content.optAmount != draft.amount)
        {
          return makeError(Error::Code::BillNotDue, "the bill has changed or is no longer due");
        }
      }

      auto expense = Expense{
        .requestId = draft.requestId,
        .categoryId = draft.categoryId,
        .optMerchant = draft.optMerchant,
        .note = draft.note,
        .spentOn = spentOn,
        .version = 1,
        .createdBy = writer.actor,
        .createdAt = formatTimestamp(writer.writtenAt),
        .optEventId = draft.optEventId,
      };

      if (auto const res = price(expense, draft, stateRes->baseCurrency, rateRes); !res)
      {
        return std::unexpected{res.error()};
      }

      auto insert = SQLite::Statement{
        _connection,
        "INSERT INTO expense (amount, currency, original_amount, rate_micro, rate_date, category_id, merchant, "
        "note, spent_on, event_id, request_id, request_hash, created_by, created_at, updated_by, updated_at) "
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?13, ?14)"};
      auto record = recordOf(expense);
      auto index = bindContent(insert, record);
      insert.bind(++index, record.requestId);
      insert.bind(++index, *hashRes);
      insert.bind(++index, expense.createdBy);
      insert.bind(++index, expense.createdAt);
      insert.exec();
      expense.id = _connection.getLastInsertRowid();

      auto const audit = detail::AuditRecord<ExpenseRecord>{
        .command = "expense.create",
        .entityId = std::to_string(expense.id),
        .optAfter = std::move(record),
      };

      return transaction.commit(audit, ExpenseCreation{.expense = std::move(expense)});
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot record expense")};
    }
  }

  Result<std::optional<Expense>> ExpenseStore::abandon(std::string const& requestId, Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.writtenAt};

      if (auto const stateRes = LedgerStore{_connection}.read(writer); !stateRes)
      {
        return std::unexpected{stateRes.error()};
      }

      auto expenseRes = findStored(_connection, requestId);

      if (!expenseRes)
      {
        return expenseRes;
      }

      if (auto const& optExpense = *expenseRes)
      {
        if (optExpense->createdBy != writer.actor)
        {
          return makeError(Error::Code::RequestIdConflict, "this requestId was already used by another member");
        }

        return expenseRes;
      }

      auto const abandonedRes = wasAbandoned(_connection, requestId, writer.actor);

      if (!abandonedRes)
      {
        return std::unexpected{abandonedRes.error()};
      }

      if (*abandonedRes)
      {
        return std::nullopt;
      }

      auto insert = SQLite::Statement{
        _connection, "INSERT INTO abandoned_request (request_id, actor, abandoned_at) VALUES (?, ?, ?)"};
      SQLite::bind(insert, requestId, writer.actor, formatTimestamp(writer.writtenAt));
      insert.exec();

      auto const audit = detail::AuditRecord<AbandonedRequestRecord>{
        .command = "expense.abandon",
        .entityId = requestId,
        .optAfter = AbandonedRequestRecord{.requestId = requestId},
      };

      return transaction.commit(audit, std::optional<Expense>{});
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot abandon a request")};
    }
  }

  Result<std::optional<Expense>> ExpenseStore::findConflicting(std::string const& requestId) const
  {
    try
    {
      return findStored(_connection, requestId);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot read a conflicting entry")};
    }
  }

  Result<Expense> ExpenseStore::update(std::int64_t const id,
                                       ExpenseUpdate const& update,
                                       Writer const& writer,
                                       Result<std::optional<ExchangeRate>> const& rateRes)
  {
    try
    {
      return change(_connection, writer, id, update.version, Replacement{.fields = update, .rateRes = rateRes});
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot update an expense")};
    }
  }

  Result<Expense> ExpenseStore::setDeleted(std::int64_t const id,
                                           std::int64_t const version,
                                           bool const isDeleted,
                                           Writer const& writer)
  {
    try
    {
      return change(_connection, writer, id, version, isDeleted ? Deletion::Delete : Deletion::Restore);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot delete or restore an expense")};
    }
  }

  Result<std::int64_t> ExpenseStore::assignEvent(EventAssignment const& assignment, Writer const& writer)
  {
    if (assignment.expenses.empty() || assignment.expenses.size() > kMaxEventAssignmentSize)
    {
      return makeError(Error::Code::InvalidInput, "invalid number of expenses to assign");
    }

    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.writtenAt};

      if (auto const res = LedgerStore{_connection}.read(writer).and_then(requireStarted); !res)
      {
        return std::unexpected{res.error()};
      }

      if (auto const res = requireEvent(_connection, assignment.eventId); !res)
      {
        return std::unexpected{res.error()};
      }

      auto update =
        SQLite::Statement{_connection,
                          "UPDATE expense SET event_id = ?, updated_by = ?, updated_at = ?, version = version + 1 "
                          "WHERE id = ? AND version = ? AND deleted_at IS NULL AND event_id IS NULL"};
      SQLite::bind(update, assignment.eventId, writer.actor, formatTimestamp(writer.writtenAt));
      auto after = assignment;

      constexpr std::int32_t kExpenseIdParameter = 4;
      constexpr std::int32_t kVersionParameter = 5;

      for (auto& expense : after.expenses)
      {
        update.bind(kExpenseIdParameter, expense.id);
        update.bind(kVersionParameter, expense.version);

        if (update.exec() != 1)
        {
          return makeError(Error::Code::VersionConflict, "an entry has changed since it was selected");
        }

        update.reset();
        ++expense.version;
      }

      auto const audit = detail::AuditRecord<EventAssignment>{
        .command = "event.assign",
        .entityId = assignment.eventId,
        .optAfter = std::move(after),
      };
      return transaction.commit(audit, static_cast<std::int64_t>(assignment.expenses.size()));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot assign expenses to an event")};
    }
  }

  Result<std::optional<Expense>> ExpenseStore::find(std::int64_t const id) const
  {
    try
    {
      return findById(_connection, id);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot read an expense")};
    }
  }

  Result<bool> ExpenseStore::needsRate(std::string const& requestId) const
  {
    try
    {
      auto query = SQLite::Statement{_connection,
                                     "SELECT 1 FROM expense WHERE request_id = ?1 "
                                     "UNION ALL SELECT 1 FROM abandoned_request WHERE request_id = ?1"};
      query.bind(1, requestId);
      return !query.executeStep();
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot check the request ID")};
    }
  }

  Result<bool> ExpenseStore::needsRate(std::int64_t const id, ExpenseUpdate const& update) const
  {
    return find(id).transform(
      [&](auto const& optBefore)
      {
        return optBefore && !optBefore->optDeletedAt && optBefore->version == update.version &&
               !canKeepConversion(*optBefore, update);
      });
  }

  Result<std::optional<ExchangeRate>> ExpenseStore::findRate(CurrencyPair const pair,
                                                             std::chrono::year_month_day const day) const
  {
    try
    {
      auto query = SQLite::Statement{_connection,
                                     "SELECT id, amount, original_amount, rate_micro, rate_date, spent_on "
                                     "FROM expense WHERE currency = ? "
                                     "AND (SELECT base_currency FROM ledger WHERE id = 1) = ? "
                                     "AND rate_date BETWEEN ? AND ? ORDER BY rate_date DESC, updated_at DESC LIMIT 1"};
      SQLite::bind(query,
                   std::string{currencyName(pair.from)},
                   std::string{currencyName(pair.to)},
                   formatDate(std::chrono::sys_days{day} - kMaxRateAge),
                   formatDate(day));

      if (!query.executeStep())
      {
        return std::nullopt;
      }

      auto const rateRes = readRate(query, query.getColumn("spent_on").getString());

      if (!rateRes)
      {
        return std::unexpected{rateRes.error()};
      }

      auto const optOriginal = detail::optionalInteger(query.getColumn("original_amount"));

      if (auto const amount = query.getColumn("amount").getInt64();
          !optOriginal || !isValidAmount(*optOriginal, maxEnteredAmount(pair.from, pair.to)) ||
          !isValidAmount(amount, kMaxExpenseAmount) || convertAmount(*optOriginal, *rateRes, pair) != amount)
      {
        return invalidExpense(query, "stored exchange rate does not match the payment");
      }

      return *rateRes;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot look for an exchange rate")};
    }
  }

  Result<LedgerList<Expense>> ExpenseStore::list(std::chrono::year_month const month,
                                                 std::chrono::year_month const currentMonth,
                                                 bool const includeDeleted) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};

      auto epochRes = detail::epochForMonth(_connection, month, currentMonth);

      if (!epochRes)
      {
        return std::unexpected{epochRes.error()};
      }

      // The usual list must say "deleted_at IS NULL" itself to be served by the
      // partial index.
      auto query = SQLite::Statement{_connection,
                                     std::string{kSelectExpense} + " FROM expense WHERE " +
                                       (includeDeleted ? "" : "deleted_at IS NULL AND ") +
                                       "spent_on BETWEEN ?1 || '-01' AND ?1 || '-31' ORDER BY spent_on DESC, id DESC"};
      query.bind(1, formatMonth(month));
      return readExpenses(query, std::move(*epochRes));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot list expenses")};
    }
  }

  Result<LedgerList<Expense>> ExpenseStore::listEvent(std::string const& eventId,
                                                      std::chrono::year_month const currentMonth) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};
      auto epochRes = detail::epochForMonth(_connection, currentMonth, currentMonth);

      if (!epochRes)
      {
        return std::unexpected{epochRes.error()};
      }

      if (auto const res = requireEvent(_connection, eventId); !res)
      {
        return std::unexpected{res.error()};
      }

      auto query =
        SQLite::Statement{_connection,
                          std::string{kSelectExpense} +
                            " FROM expense WHERE event_id = ? AND deleted_at IS NULL ORDER BY spent_on DESC, id DESC"};
      query.bind(1, eventId);
      return readExpenses(query, std::move(*epochRes));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot list the expenses of an event")};
    }
  }

  Result<FoundExpenses> ExpenseStore::search(std::vector<std::string> const& words,
                                             std::chrono::year_month const currentMonth) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};

      auto epochRes = detail::epochForMonth(_connection, currentMonth, currentMonth);

      if (!epochRes)
      {
        return std::unexpected{epochRes.error()};
      }

      auto sql = std::string{kSelectExpense} + " FROM expense WHERE deleted_at IS NULL";

      for (std::size_t i = 1; i <= words.size(); ++i)
      {
        sql += std::format(" AND (merchant LIKE ?{0} ESCAPE '\\' OR note LIKE ?{0} ESCAPE '\\' OR category_id IN "
                           "(SELECT id FROM category WHERE name LIKE ?{0} ESCAPE '\\'))",
                           i);
      }

      auto query = SQLite::Statement{_connection, sql + " ORDER BY spent_on DESC, id DESC"};

      for (auto index = 0; auto const& word : words)
      {
        query.bind(++index, patternOf(word));
      }

      auto found = FoundExpenses{.epoch = std::move(*epochRes)};

      while (query.executeStep())
      {
        auto const amount = query.getColumn("amount").getInt64();

        // Subtract the bounded subtotal first so even a damaged row cannot overflow the addition.
        if (amount < -kMaxExactInteger - found.amount || amount > kMaxExactInteger - found.amount)
        {
          return makeError(Error::Code::Internal, "a search total is out of range");
        }

        ++found.count;
        found.amount += amount;

        if (found.expenses.size() < kMaxFoundExpenses)
        {
          auto expenseRes = readExpense(query);

          if (!expenseRes)
          {
            return std::unexpected{expenseRes.error()};
          }

          found.expenses.push_back(std::move(*expenseRes));
        }
      }

      return found;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot search the expenses")};
    }
  }
} // namespace nest
