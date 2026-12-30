// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "LedgerFixture.h"

#include <nest/BalanceProjection.h>
#include <nest/Currency.h>
#include <nest/Error.h>
#include <nest/ExpenseStore.h>
#include <nest/LedgerStore.h>

#include <chrono>
#include <cstdint>
#include <format>
#include <optional>
#include <stdexcept>
#include <string>

namespace nest::test
{
  std::string requestId(std::int32_t const n)
  {
    return std::format("00000000-0000-4000-8000-{:012}", n);
  }

  LedgerFixture::LedgerFixture(std::chrono::year_month const startMonth, Currency const currency)
  {
    auto const res = LedgerStore{connection()}.setup(
      LedgerSetupRequest{.startMonth = startMonth, .initialBudget = 100'000, .actor = kActor, .baseCurrency = currency},
      startMonth);

    if (!res)
    {
      throw std::runtime_error{res.error().message};
    }

    if (!res->optEpoch)
    {
      throw std::runtime_error{"Ledger setup returned no epoch"};
    }

    _epoch = *res->optEpoch;
  }

  Writer LedgerFixture::writer(std::chrono::year_month_day const today, std::string const& actor) const
  {
    return {.actor = actor, .epoch = _epoch, .writtenAt = std::chrono::sys_days{today}, .today = today};
  }

  Writer LedgerFixture::staleWriter(std::chrono::year_month_day const today) const
  {
    auto stale = writer(today);
    stale.epoch = "another";
    return stale;
  }

  Balance LedgerFixture::balance(std::chrono::year_month const month, std::chrono::year_month const currentMonth)
  {
    auto const res = projectBalance(connection(), month, currentMonth);

    if (!res)
    {
      throw std::runtime_error{res.error().message};
    }

    if (!res->optBalance)
    {
      throw std::bad_optional_access{};
    }

    return *res->optBalance;
  }

  Result<ExpenseCreation> LedgerFixture::create(ExpenseDraft const& draft,
                                                std::chrono::year_month_day const today,
                                                std::string const& actor,
                                                std::optional<ExchangeRate> const& optRate)
  {
    return ExpenseStore{connection()}.create(draft, writer(today, actor), optRate);
  }

  Result<std::optional<Expense>> LedgerFixture::abandon(std::string const& id,
                                                        std::chrono::year_month_day const today,
                                                        std::string const& actor)
  {
    return ExpenseStore{connection()}.abandon(id, writer(today, actor));
  }

  Result<Expense> LedgerFixture::update(std::int64_t const id,
                                        ExpenseUpdate const& change,
                                        std::chrono::year_month_day const today,
                                        std::string const& actor,
                                        std::optional<ExchangeRate> const& optRate)
  {
    return ExpenseStore{connection()}.update(id, change, writer(today, actor), optRate);
  }

  Result<Expense> LedgerFixture::remove(std::int64_t const id,
                                        std::int64_t const version,
                                        std::chrono::year_month_day const today,
                                        std::string const& actor)
  {
    return ExpenseStore{connection()}.setDeleted(id, version, true, writer(today, actor));
  }

  Result<Expense> LedgerFixture::restore(std::int64_t const id,
                                         std::int64_t const version,
                                         std::chrono::year_month_day const today)
  {
    return ExpenseStore{connection()}.setDeleted(id, version, false, writer(today));
  }

  void LedgerFixture::spend(std::int64_t const amount, std::chrono::year_month_day const date)
  {
    auto const res =
      create(ExpenseDraft{.requestId = requestId(++_count), .amount = amount, .categoryId = 1, .spentOn = date}, date);

    if (!res)
    {
      throw std::runtime_error{res.error().message};
    }
  }
} // namespace nest::test
