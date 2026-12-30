pkgs: let
  inherit (pkgs.lib) getDev getLib;
  opensslLib = "${getLib pkgs.openssl}/lib";
  catchLib = "${getLib pkgs.catch2_3}/lib";
in {
  NEST_SDK = pkgs.writeText "nest-sdk.json" (
    builtins.toJSON {
      sqlitecpp = {
        includes = ["${getDev pkgs.sqlitecpp}/include"];
        defines = ["SQLITE_ENABLE_COLUMN_METADATA"];
        static = ["${getLib pkgs.sqlitecpp}/lib/libSQLiteCpp.a"];
        deps = ["sqlite"];
      };
      sqlite = {
        includes = ["${getDev pkgs.sqlite}/include"];
        shared = ["${getLib pkgs.sqlite}/lib/libsqlite3.so.0"];
      };
      crypto = {
        includes = ["${getDev pkgs.openssl}/include"];
        shared = ["${opensslLib}/libcrypto.so.3"];
      };
      ssl = {
        shared = ["${opensslLib}/libssl.so.3"];
        deps = ["crypto"];
      };
      glaze = {
        includes = ["${getDev pkgs.glaze}/include"];
        defines = ["GLZ_DISABLE_SIMD"];
      };
      jwt-cpp = {
        includes = ["${getDev pkgs.jwt-cpp}/include"];
        defines = ["JWT_DISABLE_PICOJSON"];
        deps = ["ssl"];
      };
      httplib = {
        includes = ["${getDev pkgs.httplib}/include"];
        # Leave CPPHTTPLIB_USE_NON_BLOCKING_GETADDRINFO undefined. Even 0 enables it:
        # a late glibc lookup can write to a stack frame after httplib returns.
        defines = [
          "CPPHTTPLIB_OPENSSL_SUPPORT"
          # The only httplib server is the loopback health listener.
          "CPPHTTPLIB_THREAD_POOL_COUNT=2"
        ];
        deps = ["ssl"];
      };
      crow = {
        includes = ["${getDev pkgs.crow}/include"];
        defines = ["ASIO_NO_DEPRECATED" "CROW_DISABLE_STATIC_DIR"];
        deps = ["asio"];
      };
      nlohmann_json.includes = ["${getDev pkgs.nlohmann_json}/include"];
      asio = {
        includes = ["${getDev pkgs.asio}/include"];
        defines = ["ASIO_STANDALONE"];
      };
    }
  );

  NEST_TEST_SDK = pkgs.writeText "nest-test-sdk.json" (builtins.toJSON {
    catch2 = {
      testonly = true;
      includes = ["${getDev pkgs.catch2_3}/include"];
      static = ["${catchLib}/libCatch2Main.a" "${catchLib}/libCatch2.a"];
    };
  });
}
