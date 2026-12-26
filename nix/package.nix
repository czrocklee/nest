{
  lib,
  stdenv,
  cmake,
  ninja,
  crow,
  glaze,
  sqlitecpp,
  sqlite,
  jwt-cpp,
  nlohmann_json,
  httplib,
  openssl,
  catch2_3,
  python3,
  nodejs-slim,
}: let
  canRunTests = stdenv.buildPlatform.canExecute stdenv.hostPlatform;
in
  stdenv.mkDerivation {
    pname = "nest";
    version = "0.1.0";

    src = lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions [
        ../CMakeLists.txt
        ../LICENSE
        ../asset/brand/LICENSE.txt
        ../include
        ../lib
        ../app
        ../web
        ../test
      ];
    };

    strictDeps = true;

    nativeBuildInputs = [
      cmake
      ninja
    ];

    buildInputs = [
      crow
      glaze
      sqlitecpp
      sqlite
      jwt-cpp
      nlohmann_json
      httplib
      openssl
    ];

    checkInputs = [catch2_3];
    nativeCheckInputs = [python3 nodejs-slim];

    cmakeFlags = [(lib.cmakeBool "NEST_BUILD_TESTS" canRunTests)];
    doCheck = canRunTests;

    meta = {
      description = "Household budget ledger for two";
      license = [lib.licenses.mit lib.licenses.unfreeRedistributable];
      platforms = lib.platforms.linux;
      mainProgram = "nest-server";
    };
  }
