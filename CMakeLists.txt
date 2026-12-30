cmake_minimum_required(VERSION 3.28)
project(nest VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 26)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

option(NEST_BUILD_TESTS "Build and register the CTest suites" ON)

include(GNUInstallDirs)

find_package(Threads REQUIRED)
find_package(OpenSSL REQUIRED)
find_package(SQLiteCpp CONFIG REQUIRED)
find_package(glaze CONFIG REQUIRED)
find_package(nlohmann_json CONFIG REQUIRED)
find_package(jwt-cpp CONFIG REQUIRED)
find_package(httplib CONFIG REQUIRED)

# With NON_BLOCKING_GETADDRINFO, glibc can finish a slow lookup after
# httplib has returned and write into a dead stack frame.
get_target_property(httplib_definitions httplib::httplib INTERFACE_COMPILE_DEFINITIONS)
list(FILTER httplib_definitions EXCLUDE REGEX "NON_BLOCKING_GETADDRINFO")
set_target_properties(httplib::httplib PROPERTIES INTERFACE_COMPILE_DEFINITIONS "${httplib_definitions}")

find_package(Crow CONFIG REQUIRED)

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

add_library(nest_access STATIC
  lib/AccessVerifier.cpp
  lib/JwksClient.cpp
  lib/Members.cpp
)
target_link_libraries(nest_access
  PUBLIC nest_core
  PRIVATE httplib::httplib jwt-cpp::jwt-cpp nlohmann_json::nlohmann_json
)

add_library(nest_rates STATIC lib/ExchangeRate.cpp)
target_link_libraries(nest_rates PUBLIC nest_core PRIVATE glaze::glaze httplib::httplib)

add_library(nest_admin_options STATIC app/admin/AdminOptions.cpp)
target_link_libraries(nest_admin_options PUBLIC nest_core PRIVATE glaze::glaze)

add_library(nest_server STATIC
  app/server/ExpenseRequest.cpp
  app/server/HealthListener.cpp
  app/server/Server.cpp
  app/server/ServerOptions.cpp
)
target_link_libraries(nest_server
  PUBLIC nest_access nest_rates
  PRIVATE Crow::Crow glaze::glaze httplib::httplib nlohmann_json::nlohmann_json Threads::Threads
)

add_executable(nest-server app/server/main.cpp)
target_link_libraries(nest-server PRIVATE nest_server)

add_executable(nest-admin app/admin/main.cpp)
target_link_libraries(nest-admin PRIVATE nest_admin_options)

install(TARGETS nest-server nest-admin RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
install(DIRECTORY web/ DESTINATION ${CMAKE_INSTALL_DATADIR}/nest/web)
install(FILES LICENSE DESTINATION ${CMAKE_INSTALL_DATADIR}/nest)
install(FILES asset/brand/LICENSE.txt DESTINATION ${CMAKE_INSTALL_DATADIR}/nest/asset/brand)

if(NEST_BUILD_TESTS)
  find_package(Catch2 3 CONFIG REQUIRED)
  enable_testing()

  add_library(nest_access_test_support STATIC test/AccessTestSupport.cpp)
  target_link_libraries(nest_access_test_support
    PUBLIC nest_access jwt-cpp::jwt-cpp nlohmann_json::nlohmann_json
    PRIVATE OpenSSL::Crypto
  )

  add_executable(nest-tests
    test/AccessVerifierTest.cpp
    test/AdjustmentStoreTest.cpp
    test/AuditHistoryTest.cpp
    test/BillStoreTest.cpp
    test/AdminOptionsTest.cpp
    test/BalanceProjectionTest.cpp
    test/BudgetStoreTest.cpp
    test/CalendarTest.cpp
    test/CatalogStoreTest.cpp
    test/ExchangeRateTest.cpp
    test/ExpenseRequestTest.cpp
    test/ExpenseStoreTest.cpp
    test/LedgerFixture.cpp
    test/LedgerStoreTest.cpp
    test/MembersTest.cpp
    test/MemoryStoreTest.cpp
    test/MigrationTest.cpp
    test/ServerOptionsTest.cpp
    test/TestSupport.cpp
  )
  target_link_libraries(nest-tests
    PRIVATE nest_server nest_admin_options nest_access_test_support Catch2::Catch2WithMain
  )

  include(Catch)
  catch_discover_tests(nest-tests)

  # Test-only stand-ins for Cloudflare Access; never installed.
  add_executable(nest-test-server test/integration/TestServer.cpp)
  target_link_libraries(nest-test-server PRIVATE nest_server)

  add_executable(nest-test-access test/integration/TestAccess.cpp)
  target_link_libraries(nest-test-access PRIVATE nest_access_test_support)

  find_package(Python3 3.11 REQUIRED COMPONENTS Interpreter)
  add_test(
    NAME integration.cli
    COMMAND Python3::Interpreter -I ${CMAKE_CURRENT_SOURCE_DIR}/test/integration/cli_test.py
            $<TARGET_FILE:nest-server> $<TARGET_FILE:nest-admin> ${CMAKE_CURRENT_SOURCE_DIR}/web
            $<TARGET_FILE:nest-test-server> $<TARGET_FILE:nest-test-access>
  )
  set_tests_properties(integration.cli PROPERTIES TIMEOUT 300)

  find_program(NODE_EXECUTABLE node REQUIRED)
  foreach(suite IN ITEMS adjustment audit budget catalog entry editor pending settings text)
    add_test(NAME web.${suite} COMMAND ${NODE_EXECUTABLE} --test ${CMAKE_CURRENT_SOURCE_DIR}/test/web/${suite}.test.mjs)
  endforeach()
endif()
