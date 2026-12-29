// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/BillStore.h>

#include "AuditLog.h"
#include "SqliteError.h"
#include <nest/Calendar.h>
#include <nest/Database.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <SQLiteCpp/VariadicBind.h>

#include <algorithm>
#include <utility>

namespace nest
{
  namespace
  {
    struct BillRecord final
    {
      std::int64_t categoryId = 0;
      std::string merchant{};
      std::optional<std::int64_t> amount{};
      std::optional<std::string> skippedMonth{};

      bool operator==(BillRecord const&) const = default;
    };

    // ?1 is the month to look for entries in.
    constexpr auto kSelect =
      "SELECT id, category_id, merchant, amount, skipped_month, EXISTS (SELECT 1 FROM expense "
      "WHERE expense.category_id = bill.category_id AND expense.merchant = bill.merchant COLLATE NOCASE "
      "AND expense.deleted_at IS NULL AND expense.amount > 0 AND spent_on BETWEEN ?1 || '-01' AND ?1 || '-31') "
      "FROM bill ";

    Bill readBill(SQLite::Statement& query)
    {
      return {.id = query.getColumn(0).getInt64(),
              .content = {.categoryId = query.getColumn(1).getInt64(),
                          .merchant = query.getColumn(2).getString(),
                          .optAmount = detail::optionalInteger(query.getColumn(3)),
                          .optSkippedMonth = detail::optionalText(query.getColumn(4)).and_then(parseMonth)},
              .isRecorded = query.getColumn(5).getInt() != 0};
    }

    std::vector<Bill> readBills(SQLite::Database& connection, std::chrono::year_month const month)
    {
      auto query = SQLite::Statement{connection, std::string{kSelect} + "ORDER BY id"};
      query.bind(1, formatMonth(month));
      auto bills = std::vector<Bill>{};

      while (query.executeStep())
      {
        bills.push_back(readBill(query));
      }

      return bills;
    }

    std::optional<Bill> findBill(SQLite::Database& connection,
                                 BillContent const& content,
                                 std::chrono::year_month const month)
    {
      auto query =
        SQLite::Statement{connection, std::string{kSelect} + "WHERE category_id = ?2 AND merchant = ?3 COLLATE NOCASE"};
      SQLite::bind(query, formatMonth(month), content.categoryId, content.merchant);
      return query.executeStep() ? std::optional{readBill(query)} : std::nullopt;
    }

    BillRecord recordOf(BillContent const& content)
    {
      return {.categoryId = content.categoryId,
              .merchant = content.merchant,
              .amount = content.optAmount,
              .skippedMonth = content.optSkippedMonth.transform(formatMonth)};
    }

    // The bill after a put; the ID is that of the one it replaces, if any.
    std::int64_t store(SQLite::Database& connection, std::optional<Bill> const& optBefore, BillRecord const& after)
    {
      auto statement = SQLite::Statement{
        connection,
        optBefore ? "UPDATE bill SET category_id = ?, merchant = ?, amount = ?, skipped_month = ? WHERE id = ?"
                  : "INSERT INTO bill (category_id, merchant, amount, skipped_month) VALUES (?, ?, ?, ?)"};
      SQLite::bind(statement, after.categoryId, after.merchant);

      detail::bindOptional(statement, 3, after.amount);
      detail::bindOptional(statement, 4, after.skippedMonth);

      if (optBefore)
      {
        statement.bind(5, optBefore->id);
      }

      statement.exec();
      return optBefore ? optBefore->id : connection.getLastInsertRowid();
    }
  } // namespace

  BillStore::BillStore(SQLite::Database& connection) noexcept
    : _connection{connection}
  {
  }

  Result<std::optional<Bill>> BillStore::find(std::int64_t const id, std::chrono::year_month const month) const
  {
    try
    {
      auto query = SQLite::Statement{_connection, std::string{kSelect} + "WHERE id = ?2"};
      SQLite::bind(query, formatMonth(month), id);
      return query.executeStep() ? std::optional{readBill(query)} : std::nullopt;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot read a bill"));
    }
  }

  Result<LedgerList<Bill>> BillStore::list(std::chrono::year_month const month) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};
      return LedgerList<Bill>{.optEpoch = detail::readEpoch(_connection), .rows = readBills(_connection, month)};
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot list the bills"));
    }
  }

  Result<std::vector<Bill>> BillStore::put(BillContent const& content, Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.at};
      auto const readyRes = LedgerStore{_connection}
                              .read(writer.currentMonth(), writer.epoch)
                              .and_then(requireStarted)
                              .and_then([&](auto) { return detail::requireCategory(_connection, content.categoryId); });

      if (!readyRes)
      {
        return std::unexpected(readyRes.error());
      }

      auto const optFound = findBill(_connection, content, writer.currentMonth());
      auto const optBefore = optFound.transform([](Bill const& bill) { return recordOf(bill.content); });

      auto const after = recordOf(content);
      if (optBefore == after)
      {
        return readBills(_connection, writer.currentMonth());
      }

      auto const id = store(_connection, optFound, after);
      auto const audit = detail::AuditRecord<BillRecord>{
        .command = "bill.put", .entityId = std::to_string(id), .optBefore = optBefore, .optAfter = after};
      return transaction.commit(audit, readBills(_connection, writer.currentMonth()));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot save a bill"));
    }
  }

  Result<std::vector<Bill>> BillStore::remove(std::int64_t const id, Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.at};
      auto const readyRes = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch).and_then(requireStarted);

      if (!readyRes)
      {
        return std::unexpected(readyRes.error());
      }

      auto bills = readBills(_connection, writer.currentMonth());
      auto const it = std::ranges::find(bills, id, &Bill::id);
      if (it == bills.end())
      {
        return bills;
      }

      auto statement = SQLite::Statement{_connection, "DELETE FROM bill WHERE id = ?"};
      statement.bind(1, id);
      statement.exec();
      auto const audit = detail::AuditRecord<BillRecord>{
        .command = "bill.delete", .entityId = std::to_string(id), .optBefore = recordOf(it->content)};
      bills.erase(it);
      return transaction.commit(audit, std::move(bills));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot delete a bill"));
    }
  }
} // namespace nest
