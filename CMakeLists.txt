cmake_minimum_required(VERSION 3.28)
project(nest VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 26)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

option(NEST_BUILD_TESTS "Build and register the CTest suites" ON)

find_package(OpenSSL REQUIRED)
find_package(SQLiteCpp CONFIG REQUIRED)
find_package(glaze CONFIG REQUIRED)
add_compile_options(-Wall -Wextra -Wpedantic -Werror=return-type)

add_library(nest_core STATIC
  lib/AdjustmentStore.cpp
  lib/AuditHistory.cpp
  lib/BillStore.cpp
  lib/BalanceProjection.cpp
  lib/BudgetStore.cpp
  lib/Calendar.cpp
  lib/CatalogStore.cpp
  lib/Currency.cpp
  lib/Database.cpp
  lib/Error.cpp
  lib/ExpenseStore.cpp
  lib/LedgerStore.cpp
  lib/MemoryStore.cpp
  lib/Migration.cpp
  lib/Sha256.cpp
  lib/SqliteError.cpp
  lib/Uuid.cpp
)
target_include_directories(nest_core PUBLIC include)
target_link_libraries(nest_core PUBLIC SQLiteCpp PRIVATE glaze::glaze OpenSSL::Crypto)

if(NEST_BUILD_TESTS)
  find_package(Catch2 3 CONFIG REQUIRED)
  enable_testing()

  add_executable(nest-tests
    test/AdjustmentStoreTest.cpp
    test/AuditHistoryTest.cpp
    test/BillStoreTest.cpp
    test/BalanceProjectionTest.cpp
    test/BudgetStoreTest.cpp
    test/CalendarTest.cpp
    test/CatalogStoreTest.cpp
    test/ExpenseStoreTest.cpp
    test/LedgerFixture.cpp
    test/LedgerStoreTest.cpp
    test/MemoryStoreTest.cpp
    test/MigrationTest.cpp
    test/TestSupport.cpp
  )
  target_link_libraries(nest-tests
    PRIVATE nest_core Catch2::Catch2WithMain
  )

  include(Catch)
  catch_discover_tests(nest-tests)
endif()
