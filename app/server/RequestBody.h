// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/AdjustmentStore.h>
#include <nest/BillStore.h>
#include <nest/BudgetStore.h>
#include <nest/CatalogStore.h>
#include <nest/Currency.h>
#include <nest/Error.h>
#include <nest/ExpenseStore.h>
#include <nest/MemoryStore.h>

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

namespace nest::server
{
  // Format-only validation of a POST /api/expenses body (design §7.3 step 2).
  // Types are strict: "100", 1.5 and 1e3 are not integers, and an unknown
  // field is an error rather than silently dropped content.
  // Without a matching epoch, check only what is invalid in every ledger.
  Result<ExpenseDraft> parseExpenseRequest(std::string_view body, std::optional<Currency> optBase);

  // The same for a PUT /api/expenses/{id} body.
  Result<ExpenseUpdate> parseExpenseUpdate(std::string_view body, std::optional<Currency> optBase);

  Result<EventAssignment> parseEventAssignment(std::string_view body);

  // The body of a command that only names the version it applies to.
  Result<std::int64_t> parseVersionRequest(std::string_view body);

  // A POST /api/categories body, and that of PUT /api/categories/{id}.
  Result<CategoryDraft> parseCategoryDraft(std::string_view body);
  Result<CategoryUpdate> parseCategoryUpdate(std::string_view body);

  struct AdjustmentDraft final
  {
    std::string requestId{};
    AdjustmentContent content{};
  };

  struct AdjustmentUpdate final
  {
    std::int64_t version = 0;
    AdjustmentContent content{};
  };

  // A POST /api/adjustments body, and that of PUT /api/adjustments/{id}.
  Result<AdjustmentDraft> parseAdjustmentDraft(std::string_view body);
  Result<AdjustmentUpdate> parseAdjustmentUpdate(std::string_view body);

  // A PUT /api/bills body.
  Result<BillContent> parseBillPut(std::string_view body);

  // A POST /api/budget-changes/preview body.
  Result<BudgetEdit> parseBudgetPreview(std::string_view body);

  struct BudgetPut final
  {
    BudgetEdit edit{};
    std::chrono::year_month expectedAsOfMonth{};
  };

  // A PUT /api/budget-changes/{month} body, month being that of the URL.
  Result<BudgetPut> parseBudgetPut(std::chrono::year_month month, std::string_view body);

  // A PUT /api/memories/{month} body, and that of PUT /api/events/{id}.
  Result<MonthMemory> parseMonthMemory(std::string const& month, std::string_view body);
  Result<LifeEvent> parseLifeEvent(std::string const& id, std::string_view body);

  struct LedgerSetup final
  {
    std::chrono::year_month startMonth{};
    std::int64_t initialBudget = 0;
    Currency baseCurrency = Currency::Jpy;
  };

  // A POST /api/ledger body.
  Result<LedgerSetup> parseLedgerSetup(std::string_view body);
} // namespace nest::server
