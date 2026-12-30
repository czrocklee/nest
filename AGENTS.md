# Nest Agent Guide

Nest is a household budget ledger for two people: a C++26 server (Crow + SQLite) behind Cloudflare Tunnel and Access, a build-free PWA, and a NixOS module. The design of record is [doc/design.md](doc/design.md); read the sections relevant to a change before editing.

## Development workflow

- Enter the pinned environment with `nix develop`. The deployment flake (`nixos-config`) uses the same nixpkgs revision; building and testing Nest needs only this checkout.
- Build and test: `bazel test //...`. For Clang, enter `nix develop .#clang` instead of the default shell.
- Package and sandbox tests: `nix build`.
- After changing `web/`, run the Firefox tests separately after `bazel test //...`. On x86-64 Linux, leave the build shell and run `nix develop .#browser -c node --test --test-concurrency=2 test/browser/*.test.mjs` to match CI’s Firefox, Node and fonts.
- To use your own Firefox, run `node --test test/browser/*.test.mjs` in the build shell with `firefox` on `PATH` or `FIREFOX` set. Both routes use the programs in `bazel-bin/` (or `NEST_BUILD`); `NEST_WEB` tests another copy of the page.
- For C++ changes on x86-64 Linux, run `nix develop .#lint -c bazel test //:lint --keep_going --jobs=4` outside other development shells. Neither `bazel test //...` nor `nix build` runs this check.
- Format changed C++ files with `clang-format -i` using the repository’s `.clang-format`; format changed Nix files by name (`nix fmt -- nix/module.nix`); without a name it waits for input.

## Repository rules

- Follow the local C++ conventions: east `const`, `_camelCase` members, `kCamelCase` constants, `opt`/`res` names, `final` concrete classes, nested namespaces, include groups (paired, local/project, third-party, standard).
- Recoverable failures travel as `nest::Result<T>`. Invalid requests are always 4xx and never abort the process.
- Contain third-party exceptions (SQLiteCpp, jwt-cpp, nlohmann_json, glaze, Crow, httplib) at the adapter that calls them.
- The server binds loopback only; never add a bind-address option or an identity bypass to a shipped binary.
- Every ledger write and its audit record commit in one transaction (design §7.3, §7.4).
- Pre-launch: edit schema v1 in place and recreate test databases. At launch, freeze v1. From then on, add a migration step for each schema change and never edit an applied one (design §§7.5, 15).
- Put all UI copy in both `web/zh.js` and `web/en.js`. Compose sentences inside each language file so word order and punctuation can differ. Translate server errors by code, not by displaying the English log message. Default category names are shared ledger data, not translations. Run `test/web/text.test.mjs` to catch missing, unused or hard-coded text.
- Keep the brand artwork and app icons (`web/icon.svg`, `web/icon-*.png`) unmodified unless explicitly authorized. See [the brand license](asset/brand/LICENSE.txt).
- Use English for code comments, commit messages, and documentation. Write a comment only for constraints, contracts, or reasoning the code cannot show.
- Commits use Conventional Commits (`feat(server): ...`, `test(ledger): ...`).
