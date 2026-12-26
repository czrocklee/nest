# Nest Agent Guide

Nest is a household budget ledger for two people: a C++26 server (Crow + SQLite) behind Cloudflare Tunnel and Access, a build-free PWA, and a NixOS module consumed by `~/nixos-config`. The design of record is [doc/design.md](doc/design.md); read the sections relevant to a change before editing.

## Development workflow

- Enter the pinned environment with `nix develop` (nixpkgs is locked to the same revision as nixos-config).
- Build and test: `cmake -S . -B build -G Ninja && cmake --build build && ctest --test-dir build --output-on-failure`.
- Package and sandbox tests: `nix build .#nest`.
- After changing `web/`, also run the page in Firefox, which neither of these does: `node --test test/browser/*.test.mjs` (about a minute). It needs `firefox` on the `PATH` (or `FIREFOX`) and the test programs in `build/` (or `NEST_BUILD`); `NEST_WEB` tests another copy of the page.
- Format changed C++ files with `clang-format -i` (`.clang-format` is copied from Aobus); format changed Nix files by name (`nix fmt -- nix/module.nix`); without a name it waits for input.

## Repository rules

- Follow the Aobus C++ conventions in spirit: east `const`, `_camelCase` members, `kCamelCase` constants, `opt`/`res` names, `final` concrete classes, nested namespaces, include groups (paired, local/project, third-party, standard).
- Recoverable failures travel as `nest::Result<T>`. Invalid requests are always 4xx and never abort the process.
- Contain third-party exceptions (SQLiteCpp, jwt-cpp, nlohmann_json, glaze, Crow, httplib) at the adapter that calls them.
- The server binds loopback only; never add a bind-address option or an identity bypass to a shipped binary.
- Every ledger write and its audit record commit in one transaction (design §7.3, §7.4).
- Until production launches with real data, schema v1 is edited in place and test databases are simply recreated. From launch on, schema changes add a migration step and never edit an applied one (design §7.5).
- Put every word of the page into both `web/zh.js` and `web/en.js`, as whole sentences; `test/web/text.test.mjs` finds what is missing, unused or written elsewhere.
- Use English for code comments, commit messages, and documentation. Write a comment only for constraints, contracts, or reasoning the code cannot show.
- Commits use Conventional Commits (`feat(server): ...`, `test(ledger): ...`).
