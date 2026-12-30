// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/LedgerStore.h>

#include "AuditLog.h"
#include "SqliteError.h"
#include <nest/Calendar.h>
#include <nest/Currency.h>
#include <nest/Error.h>
#include <nest/Uuid.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/VariadicBind.h>

#include <chrono>
#include <cstdint>
#include <expected>
#include <format>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

namespace nest
{
  struct LedgerSetupRecord final
  {
    std::string startMonth{};
    std::int64_t initialBudget = 0;
    std::string epoch{};
    std::string baseCurrency{};
  };

  namespace
  {
    LedgerStatus statusFor(std::chrono::year_month const startMonth, std::chrono::year_month const currentMonth)
    {
      return startMonth > currentMonth ? LedgerStatus::NotStarted : LedgerStatus::Active;
    }

    std::unexpected<Error> notInitialized()
    {
      return makeError(Error::Code::LedgerNotInitialized, "the ledger has not been set up");
    }
  } // namespace

  LedgerStore::LedgerStore(SQLite::Database& connection) noexcept
    : _connection{connection}
  {
  }

  Result<LedgerState> LedgerStore::read(std::chrono::year_month const currentMonth) const
  {
    try
    {
      auto query = SQLite::Statement{_connection,
                                     "SELECT start_month, epoch, base_currency, (SELECT max(id) FROM audit_log) "
                                     "FROM ledger WHERE id = 1"};

      if (!query.executeStep())
      {
        return LedgerState{};
      }

      auto const optStartMonth = parseMonth(query.getColumn(0).getString());

      if (!optStartMonth)
      {
        return makeError(Error::Code::Storage, "ledger.start_month is not a valid month");
      }

      auto const optBaseCurrency = parseCurrency(query.getColumn(2).getString());

      if (!optBaseCurrency)
      {
        return makeError(Error::Code::Storage, "ledger.base_currency is not a supported currency");
      }

      return LedgerState{
        .status = statusFor(*optStartMonth, currentMonth),
        .optStartMonth = optStartMonth,
        .optEpoch = query.getColumn(1).getString(),
        .baseCurrency = *optBaseCurrency,
        .lastAuditId = query.getColumn(3).getInt64(),
      };
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot read ledger")};
    }
  }

  Result<LedgerState> LedgerStore::read(std::chrono::year_month const currentMonth, std::string_view const epoch) const
  {
    auto stateRes = read(currentMonth);

    if (stateRes)
    {
      if (auto const res = detail::requireEpoch(stateRes->optEpoch, epoch); !res)
      {
        return std::unexpected{res.error()};
      }
    }

    return stateRes;
  }

  Result<LedgerState> LedgerStore::read(Writer const& writer) const
  {
    return read(writer.currentMonth(), writer.epoch);
  }

  Result<LedgerState> LedgerStore::setup(LedgerSetupRequest const& request, std::chrono::year_month const currentMonth)
  {
    if (!request.startMonth.ok())
    {
      return makeError(Error::Code::InvalidInput, "startMonth is not a valid month");
    }

    if (request.initialBudget < 0 || request.initialBudget > kMaxMonthlyBudget)
    {
      return makeError(
        Error::Code::InvalidInput, std::format("initialBudget must be between 0 and {}", kMaxMonthlyBudget));
    }

    if (request.actor.empty())
    {
      return makeError(Error::Code::InvalidInput, "actor is required");
    }

    try
    {
      auto transaction = detail::LedgerWrite{_connection, request.actor, request.requestedAt};

      if (_connection.execAndGet("SELECT count(*) FROM ledger").getInt() != 0)
      {
        return makeError(Error::Code::LedgerInitialized, "ledger is already initialized");
      }

      auto const startMonth = formatMonth(request.startMonth);
      auto const at = formatTimestamp(request.requestedAt);
      auto const epoch = generateUuid();

      auto const baseCurrency = std::string{currencyName(request.baseCurrency)};
      auto insertLedger = SQLite::Statement{
        _connection,
        "INSERT INTO ledger (id, start_month, epoch, created_by, created_at, base_currency) VALUES (1, ?, ?, ?, ?, ?)"};
      SQLite::bind(insertLedger, startMonth, epoch, request.actor, at, baseCurrency);
      insertLedger.exec();

      auto insertBudget = SQLite::Statement{
        _connection, "INSERT INTO budget_change (effective_month, amount, set_by, set_at) VALUES (?, ?, ?, ?)"};
      SQLite::bind(insertBudget, startMonth, request.initialBudget, request.actor, at);
      insertBudget.exec();

      auto const audit = detail::AuditRecord<LedgerSetupRecord>{
        .command = "ledger.setup",
        .entityId = "1",
        .optAfter =
          LedgerSetupRecord{
            .startMonth = startMonth,
            .initialBudget = request.initialBudget,
            .epoch = epoch,
            .baseCurrency = baseCurrency,
          },
      };

      auto res = transaction.commit(audit,
                                    LedgerState{
                                      .status = statusFor(request.startMonth, currentMonth),
                                      .optStartMonth = request.startMonth,
                                      .optEpoch = epoch,
                                      .baseCurrency = request.baseCurrency,
                                    });
      // The audit insert ends this transaction, and we still own the connection.
      if (res)
      {
        res->lastAuditId = _connection.getLastInsertRowid();
      }

      return res;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot set up ledger")};
    }
  }

  Result<std::chrono::year_month> requireStarted(LedgerState const& state)
  {
    if (!state.optStartMonth)
    {
      return notInitialized();
    }

    if (state.status == LedgerStatus::NotStarted)
    {
      return makeError(
        Error::Code::LedgerNotStarted, std::format("the ledger starts in {}", formatMonth(*state.optStartMonth)));
    }

    return *state.optStartMonth;
  }

  Result<std::chrono::year_month> requireLedgerMonth(LedgerState const& state,
                                                     std::chrono::year_month const month,
                                                     std::chrono::year_month const currentMonth)
  {
    auto startMonthRes = requireStarted(state);

    if (startMonthRes && (month < *startMonthRes || month > currentMonth))
    {
      return makeError(
        Error::Code::InvalidInput,
        std::format("month must be between {} and {}", formatMonth(*startMonthRes), formatMonth(currentMonth)));
    }

    return startMonthRes;
  }

  Result<> requireEntryDate(LedgerState const& state,
                            std::chrono::year_month_day const date,
                            std::chrono::year_month_day const today,
                            std::string_view const field)
  {
    auto const startMonthRes = requireStarted(state);

    if (!startMonthRes)
    {
      return std::unexpected{startMonthRes.error()};
    }

    if (auto const firstDay = *startMonthRes / std::chrono::day{1}; date < firstDay || date > today)
    {
      return makeError(Error::Code::InvalidInput,
                       std::format("{} must be between {} and {}", field, formatDate(firstDay), formatDate(today)));
    }

    return {};
  }

  std::string_view ledgerStatusName(LedgerStatus const status) noexcept
  {
    switch (status)
    {
      case LedgerStatus::Uninitialized: return "uninitialized";
      case LedgerStatus::NotStarted: return "not_started";
      case LedgerStatus::Active: return "active";
    }

    return "uninitialized";
  }
} // namespace nest

namespace nest::detail
{
  Result<> requireCategory(SQLite::Database const& connection, std::int64_t const categoryId)
  {
    auto query = SQLite::Statement{connection, "SELECT 1 FROM category WHERE id = ?"};
    query.bind(1, categoryId);
    return query.executeStep() ? Result<>{} : makeError(Error::Code::InvalidInput, "categoryId names no category");
  }

  std::optional<std::string> readEpoch(SQLite::Database const& connection)
  {
    auto query = SQLite::Statement{connection, "SELECT epoch FROM ledger WHERE id = 1"};
    return query.executeStep() ? std::optional{query.getColumn(0).getString()} : std::nullopt;
  }

  Result<> requireEpoch(std::optional<std::string> const& optEpoch, std::optional<std::string_view> const optExpected)
  {
    if (!optEpoch)
    {
      return notInitialized();
    }

    if (optExpected && *optExpected != *optEpoch)
    {
      return std::unexpected{Error{
        .code = Error::Code::LedgerRestored,
        .message = "the ledger was restored after this page was loaded",
        .optEpoch = optEpoch,
      }};
    }

    return {};
  }

  Result<std::string> epochForMonth(SQLite::Database& connection,
                                    std::chrono::year_month const month,
                                    std::chrono::year_month const currentMonth)
  {
    auto stateRes = LedgerStore{connection}.read(currentMonth);
    auto const monthRes =
      stateRes.and_then([&](LedgerState const& state) { return requireLedgerMonth(state, month, currentMonth); });

    if (!monthRes)
    {
      return std::unexpected{monthRes.error()};
    }

    if (!stateRes->optEpoch)
    {
      return notInitialized();
    }

    return std::move(*stateRes->optEpoch);
  }
} // namespace nest::detail
