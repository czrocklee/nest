// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/ExpenseStore.h>

#include "AuditLog.h"
#include "Sha256.h"
#include "SqliteError.h"
#include <nest/BillStore.h>
#include <nest/Calendar.h>
#include <nest/Database.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <SQLiteCpp/VariadicBind.h>

#include <format>
#include <utility>
#include <variant>

namespace nest
{
  namespace
  {
    struct ExpenseRecord final
    {
      std::string requestId{};
      std::int64_t amount = 0;
      std::string currency{};
      std::optional<std::int64_t> originalAmount{};
      std::optional<std::int64_t> rateMicro{};
      std::optional<std::string> rateDate{};
      std::int64_t categoryId = 0;
      std::optional<std::string> merchant{};
      std::string note{};
      std::string spentOn{};
      std::int64_t version = 0;
      std::optional<std::string> deletedAt{};
      std::optional<std::string> eventId{};
    };

    struct AbandonedRequestRecord final
    {
      std::string requestId{};
    };

    constexpr auto kSelectExpense =
      "SELECT id, request_id, amount, currency, original_amount, rate_micro, rate_date, category_id, merchant, note, "
      "spent_on, version, created_by, created_at, deleted_at, event_id";

    // Bind the same values to SQLite that the audit log records.
    ExpenseRecord recordOf(Expense const& expense)
    {
      auto const& optConversion = expense.optConversion;
      return {.requestId = expense.requestId,
              .amount = expense.amount,
              .currency = std::string{currencyName(expense.currency)},
              .originalAmount = optConversion.transform([](Conversion const& it) { return it.originalAmount; }),
              .rateMicro = optConversion.transform([](Conversion const& it) { return it.rate.micro; }),
              .rateDate = optConversion.transform([](Conversion const& it) { return formatDate(it.rate.date); }),
              .categoryId = expense.categoryId,
              .merchant = expense.optMerchant,
              .note = expense.note,
              .spentOn = expense.spentOn,
              .version = expense.version,
              .deletedAt = expense.optDeletedAt,
              .eventId = expense.optEventId};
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
    void bindContent(SQLite::Statement& statement, ExpenseRecord const& record)
    {
      SQLite::bind(statement, record.amount, record.currency);
      detail::bindOptional(statement, 3, record.originalAmount);
      detail::bindOptional(statement, 4, record.rateMicro);
      detail::bindOptional(statement, 5, record.rateDate);
      statement.bind(6, record.categoryId);
      detail::bindOptional(statement, 7, record.merchant);
      statement.bind(8, record.note);
      statement.bind(9, record.spentOn);
      detail::bindOptional(statement, 10, record.eventId);
    }

    ExchangeRate readRate(SQLite::Column const& micro, SQLite::Column const& date)
    {
      return {.micro = micro.getInt64(), .date = parseDate(date.getString()).value()};
    }

    Expense readExpense(SQLite::Statement& query)
    {
      return Expense{
        .id = query.getColumn(0).getInt64(),
        .requestId = query.getColumn(1).getString(),
        .amount = query.getColumn(2).getInt64(),
        .currency = parseCurrency(query.getColumn(3).getString()).value(),
        .optConversion = query.getColumn(4).isNull()
                           ? std::nullopt
                           : std::optional{Conversion{.originalAmount = query.getColumn(4).getInt64(),
                                                      .rate = readRate(query.getColumn(5), query.getColumn(6))}},
        .categoryId = query.getColumn(7).getInt64(),
        .optMerchant = detail::optionalText(query.getColumn(8)),
        .note = query.getColumn(9).getString(),
        .spentOn = query.getColumn(10).getString(),
        .version = query.getColumn(11).getInt64(),
        .createdBy = query.getColumn(12).getString(),
        .createdAt = query.getColumn(13).getString(),
        .optDeletedAt = detail::optionalText(query.getColumn(14)),
        .optEventId = detail::optionalText(query.getColumn(15)),
      };
    }

    std::vector<Expense> readExpenses(SQLite::Statement& query)
    {
      auto expenses = std::vector<Expense>{};
      while (query.executeStep())
      {
        expenses.push_back(readExpense(query));
      }
      return expenses;
    }

    // An abandonment by this actor stops a creation but confirms a repeated abandonment.
    Result<bool> wasAbandoned(SQLite::Database& connection, std::string const& requestId, std::string const& actor)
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

    SQLite::Statement byRequest(SQLite::Database& connection, std::string const& requestId)
    {
      auto query =
        SQLite::Statement{connection, std::string{kSelectExpense} + ", request_hash FROM expense WHERE request_id = ?"};
      query.bind(1, requestId);
      return query;
    }

    std::optional<Expense> findStored(SQLite::Database& connection, std::string const& requestId)
    {
      auto query = byRequest(connection, requestId);
      return query.executeStep() ? std::optional{readExpense(query)} : std::nullopt;
    }

    bool keepsRate(Expense const& before, ExpenseUpdate const& update)
    {
      return before.optConversion && update.currency == before.currency &&
             update.amount == before.optConversion->originalAmount && formatDate(update.spentOn) == before.spentOn;
    }

    Result<> price(Expense& expense,
                   CurrencyPair const pair,
                   std::int64_t const amount,
                   std::optional<ExchangeRate> const& optRate)
    {
      auto const limit = maxEnteredAmount(pair.from, pair.to);
      if (amount == 0 || amount < -limit || amount > limit)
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

      if (!optRate)
      {
        return makeError(Error::Code::Unavailable, "no exchange rate is available");
      }

      expense.amount = convertAmount(amount, *optRate, pair);
      expense.optConversion = Conversion{.originalAmount = amount, .rate = *optRate};

      if (expense.amount < -kMaxExpenseAmount || expense.amount > kMaxExpenseAmount)
      {
        return makeError(Error::Code::InvalidInput, "converted amount is outside the allowed range");
      }

      return {};
    }

    Result<> requireEvent(SQLite::Database& connection, std::string const& eventId)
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

    std::optional<Expense> findById(SQLite::Database& connection, std::int64_t const id)
    {
      auto query = SQLite::Statement{connection, std::string{kSelectExpense} + " FROM expense WHERE id = ?"};
      query.bind(1, id);
      return query.executeStep() ? std::optional{readExpense(query)} : std::nullopt;
    }

    struct Replacement final
    {
      ExpenseUpdate const& fields;
      std::optional<ExchangeRate> optRate;
    };

    enum class Deletion : std::uint8_t
    {
      Delete,
      Restore
    };

    Result<Expense> change(SQLite::Database& connection,
                           Writer const& writer,
                           std::int64_t const id,
                           std::int64_t const version,
                           std::variant<Replacement, Deletion> const& operation)
    {
      auto transaction = detail::LedgerWrite{connection, writer.actor, writer.at};
      auto const stateRes = LedgerStore{connection}.read(writer.currentMonth(), writer.epoch);
      if (!stateRes)
      {
        return std::unexpected(stateRes.error());
      }

      if (auto const res = requireStarted(*stateRes); !res)
      {
        return std::unexpected(res.error());
      }

      auto optExpense = findById(connection, id);

      if (!optExpense)
      {
        return makeError(Error::Code::NotFound, "no such entry");
      }

      auto& expense = *optExpense;
      auto const* const replacement = std::get_if<Replacement>(&operation);
      auto const restore = !replacement && std::get<Deletion>(operation) == Deletion::Restore;
      if (expense.version != version || expense.optDeletedAt.has_value() != restore)
      {
        return makeError(Error::Code::VersionConflict, "the entry has changed since it was read");
      }

      auto before = recordOf(expense);
      auto const at = formatTimestamp(writer.at);
      if (replacement)
      {
        auto const& fields = replacement->fields;
        if (auto const res = checkContent(connection, *stateRes, writer, fields); !res)
        {
          return std::unexpected(res.error());
        }

        auto const optRate = keepsRate(expense, fields) ? expense.optConversion->rate : replacement->optRate;
        if (auto const res = price(expense, {fields.currency, stateRes->baseCurrency}, fields.amount, optRate); !res)
        {
          return std::unexpected(res.error());
        }

        expense.categoryId = fields.categoryId;
        expense.optMerchant = fields.optMerchant;
        expense.note = fields.note;
        expense.spentOn = formatDate(fields.spentOn);
        expense.optEventId = fields.optEventId;
      }
      else
      {
        expense.optDeletedAt = restore ? std::nullopt : std::optional{at};
      }
      ++expense.version;

      auto update = SQLite::Statement{
        connection,
        "UPDATE expense SET amount = ?, currency = ?, original_amount = ?, rate_micro = ?, rate_date = ?, "
        "category_id = ?, merchant = ?, note = ?, spent_on = ?, event_id = ?, version = ?, deleted_at = ?, "
        "updated_by = ?, updated_at = ? WHERE id = ?"};
      auto after = recordOf(expense);
      bindContent(update, after);
      update.bind(11, after.version);
      detail::bindOptional(update, 12, after.deletedAt);
      update.bind(13, writer.actor);
      update.bind(14, at);
      update.bind(15, id);
      update.exec();

      auto const* const command = replacement ? "expense.update" : (restore ? "expense.restore" : "expense.delete");
      auto const audit = detail::AuditRecord<ExpenseRecord>{.command = command,
                                                            .entityId = std::to_string(id),
                                                            .optBefore = std::move(before),
                                                            .optAfter = std::move(after)};
      return transaction.commit(audit, std::move(expense));
    }
  } // namespace

  ExpenseStore::ExpenseStore(SQLite::Database& connection) noexcept
    : _connection{connection}
  {
  }

  Result<ExpenseCreation> ExpenseStore::create(ExpenseDraft const& draft,
                                               Writer const& writer,
                                               std::optional<ExchangeRate> const& optRate)
  {
    auto const spentOn = formatDate(draft.spentOn);
    auto const hashRes = detail::sha256Hex(canonicalRequest(draft, writer.actor, spentOn));

    if (!hashRes)
    {
      return std::unexpected(hashRes.error());
    }

    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.at};
      auto const stateRes = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch);

      if (!stateRes)
      {
        return std::unexpected(stateRes.error());
      }

      auto const abandonedRes = wasAbandoned(_connection, draft.requestId, writer.actor);
      if (!abandonedRes)
      {
        return std::unexpected(abandonedRes.error());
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

        return ExpenseCreation{.expense = readExpense(stored), .isReplay = true};
      }

      if (auto const res = checkContent(_connection, *stateRes, writer, draft); !res)
      {
        return std::unexpected(res.error());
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
          return std::unexpected(billRes.error());
        }
        auto const& bill = *billRes;
        if (!bill || bill->isRecorded || bill->content.optSkippedMonth == month ||
            bill->content.categoryId != draft.categoryId || bill->content.merchant != draft.optMerchant ||
            bill->content.optAmount != draft.amount)
        {
          return makeError(Error::Code::BillNotDue, "the bill has changed or is no longer due");
        }
      }

      auto expense = Expense{.requestId = draft.requestId,
                             .categoryId = draft.categoryId,
                             .optMerchant = draft.optMerchant,
                             .note = draft.note,
                             .spentOn = spentOn,
                             .version = 1,
                             .createdBy = writer.actor,
                             .createdAt = formatTimestamp(writer.at),
                             .optEventId = draft.optEventId};

      if (auto const res = price(expense, {draft.currency, stateRes->baseCurrency}, draft.amount, optRate); !res)
      {
        return std::unexpected(res.error());
      }

      auto insert = SQLite::Statement{
        _connection,
        "INSERT INTO expense (amount, currency, original_amount, rate_micro, rate_date, category_id, merchant, "
        "note, spent_on, event_id, request_id, request_hash, created_by, created_at, updated_by, updated_at) "
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?13, ?14)"};
      auto record = recordOf(expense);
      bindContent(insert, record);
      insert.bind(11, record.requestId);
      insert.bind(12, *hashRes);
      insert.bind(13, expense.createdBy);
      insert.bind(14, expense.createdAt);
      insert.exec();
      expense.id = _connection.getLastInsertRowid();

      auto const audit = detail::AuditRecord<ExpenseRecord>{
        .command = "expense.create", .entityId = std::to_string(expense.id), .optAfter = std::move(record)};

      return transaction.commit(audit, ExpenseCreation{.expense = std::move(expense)});
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot record expense"));
    }
  }

  Result<std::optional<Expense>> ExpenseStore::abandon(std::string const& requestId, Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.at};
      if (auto const stateRes = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch); !stateRes)
      {
        return std::unexpected(stateRes.error());
      }

      if (auto optExpense = findStored(_connection, requestId))
      {
        if (optExpense->createdBy != writer.actor)
        {
          return makeError(Error::Code::RequestIdConflict, "this requestId was already used by another member");
        }

        return optExpense;
      }

      auto const abandonedRes = wasAbandoned(_connection, requestId, writer.actor);
      if (!abandonedRes)
      {
        return std::unexpected(abandonedRes.error());
      }

      if (*abandonedRes)
      {
        return std::nullopt;
      }

      auto insert = SQLite::Statement{
        _connection, "INSERT INTO abandoned_request (request_id, actor, abandoned_at) VALUES (?, ?, ?)"};
      SQLite::bind(insert, requestId, writer.actor, formatTimestamp(writer.at));
      insert.exec();

      auto const audit =
        detail::AuditRecord<AbandonedRequestRecord>{.command = "expense.abandon",
                                                    .entityId = requestId,
                                                    .optAfter = AbandonedRequestRecord{.requestId = requestId}};

      return transaction.commit(audit, std::optional<Expense>{});
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot abandon a request"));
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
      return std::unexpected(detail::sqliteError(exception, "cannot read a conflicting entry"));
    }
  }

  Result<Expense> ExpenseStore::update(std::int64_t const id,
                                       ExpenseUpdate const& update,
                                       Writer const& writer,
                                       std::optional<ExchangeRate> const& optRate)
  {
    try
    {
      return change(_connection, writer, id, update.version, Replacement{update, optRate});
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot update an expense"));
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
      return std::unexpected(detail::sqliteError(exception, "cannot delete or restore an expense"));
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
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.at};
      if (auto const res = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch).and_then(requireStarted);
          !res)
      {
        return std::unexpected(res.error());
      }
      if (auto const res = requireEvent(_connection, assignment.eventId); !res)
      {
        return std::unexpected(res.error());
      }

      auto update =
        SQLite::Statement{_connection,
                          "UPDATE expense SET event_id = ?, updated_by = ?, updated_at = ?, version = version + 1 "
                          "WHERE id = ? AND version = ? AND deleted_at IS NULL AND event_id IS NULL"};
      SQLite::bind(update, assignment.eventId, writer.actor, formatTimestamp(writer.at));
      auto after = assignment;
      for (auto& expense : after.expenses)
      {
        update.bind(4, expense.id);
        update.bind(5, expense.version);
        if (update.exec() != 1)
        {
          return makeError(Error::Code::VersionConflict, "an entry has changed since it was selected");
        }
        update.reset();
        ++expense.version;
      }

      auto const audit = detail::AuditRecord<EventAssignment>{
        .command = "event.assign", .entityId = assignment.eventId, .optAfter = std::move(after)};
      return transaction.commit(audit, static_cast<std::int64_t>(assignment.expenses.size()));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot assign expenses to an event"));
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
      return std::unexpected(detail::sqliteError(exception, "cannot read an expense"));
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
      return std::unexpected(detail::sqliteError(exception, "cannot check the request ID"));
    }
  }

  Result<bool> ExpenseStore::needsRate(std::int64_t const id, ExpenseUpdate const& update) const
  {
    return find(id).transform([&](auto const& optBefore) { return optBefore && !keepsRate(*optBefore, update); });
  }

  Result<std::optional<ExchangeRate>> ExpenseStore::findRate(CurrencyPair const pair,
                                                             std::chrono::year_month_day const day) const
  {
    try
    {
      auto query = SQLite::Statement{_connection,
                                     "SELECT rate_micro, rate_date FROM expense WHERE currency = ? "
                                     "AND (SELECT base_currency FROM ledger WHERE id = 1) = ? "
                                     "AND rate_date BETWEEN ? AND ? ORDER BY rate_date DESC, updated_at DESC LIMIT 1"};
      SQLite::bind(query,
                   std::string{currencyName(pair.from)},
                   std::string{currencyName(pair.to)},
                   formatDate(std::chrono::sys_days{day} - kMaxRateAge),
                   formatDate(day));
      return query.executeStep() ? std::optional{readRate(query.getColumn(0), query.getColumn(1))} : std::nullopt;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot look for an exchange rate"));
    }
  }

  Result<LedgerList<Expense>> ExpenseStore::list(std::chrono::year_month const month,
                                                 std::chrono::year_month const currentMonth,
                                                 bool const includeDeleted) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};

      auto const epochRes = detail::epochForMonth(_connection, month, currentMonth);
      if (!epochRes)
      {
        return std::unexpected(epochRes.error());
      }

      // The usual list must say "deleted_at IS NULL" itself to be served by the
      // partial index.
      auto query = SQLite::Statement{_connection,
                                     std::string{kSelectExpense} + " FROM expense WHERE " +
                                       (includeDeleted ? "" : "deleted_at IS NULL AND ") +
                                       "spent_on BETWEEN ?1 || '-01' AND ?1 || '-31' ORDER BY spent_on DESC, id DESC"};
      query.bind(1, formatMonth(month));
      return LedgerList<Expense>{.optEpoch = *epochRes, .rows = readExpenses(query)};
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot list expenses"));
    }
  }

  Result<LedgerList<Expense>> ExpenseStore::listEvent(std::string const& eventId,
                                                      std::chrono::year_month const currentMonth) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};
      auto const stateRes = LedgerStore{_connection}.read(currentMonth);
      if (auto const res = stateRes.and_then(requireStarted); !res)
      {
        return std::unexpected(res.error());
      }
      if (auto const res = requireEvent(_connection, eventId); !res)
      {
        return std::unexpected(res.error());
      }

      auto query =
        SQLite::Statement{_connection,
                          std::string{kSelectExpense} +
                            " FROM expense WHERE event_id = ? AND deleted_at IS NULL ORDER BY spent_on DESC, id DESC"};
      query.bind(1, eventId);
      return LedgerList<Expense>{.optEpoch = stateRes->optEpoch, .rows = readExpenses(query)};
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot list the expenses of an event"));
    }
  }

  Result<FoundExpenses> ExpenseStore::search(std::vector<std::string> const& words,
                                             std::chrono::year_month const currentMonth) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};

      auto const stateRes = LedgerStore{_connection}.read(currentMonth);
      if (auto const res = stateRes.and_then(requireStarted); !res)
      {
        return std::unexpected(res.error());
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

      auto found = FoundExpenses{.epoch = *stateRes->optEpoch};

      while (query.executeStep())
      {
        ++found.count;
        found.amount += query.getColumn("amount").getInt64();

        if (found.expenses.size() < kMaxFoundExpenses)
        {
          found.expenses.push_back(readExpense(query));
        }
      }

      return found;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot search the expenses"));
    }
  }
} // namespace nest
