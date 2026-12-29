{ source, storePath, nixpkgs }:
let
  system = builtins.currentSystem;
  pkgsPath = builtins.toPath nixpkgs;
  lib = import (pkgsPath + "/lib");
  # Exercise the exported module's default without evaluating either package recipe.
  package = { type = "derivation"; name = "nest"; outPath = storePath; };
  flake = import (builtins.toPath source + "/flake.nix");
  outputs = flake.outputs {
    self.packages.${system}.nest = package;
    nixpkgs = pkgsPath;
    bazelPkgs = {};
    aobusToolchain = {};
  };
  configFor = fault: (import (pkgsPath + "/nixos/lib/eval-config.nix") {
    inherit system;
    modules = [ outputs.nixosModules.default {
      system.stateVersion = "26.05";
      services.nest = {
        enable = true;
        timeZone = "Etc/UTC";
        access.teamDomain = "household.cloudflareaccess.com";
        users = if fault == "members" then {} else {
          "a@example.test" = "A";
          "b@example.test" = "B";
        };
        instances = {
          alpha = {
            port = 8470;
            healthPort = 9470;
            publicOrigin = "https://alpha.example.test";
            access.audience = "alpha";
          };
          beta = {
            port = if fault == "ports" then 9470 else 8471;
            healthPort = 9471;
            user = if fault == "user" then "nest-alpha" else "custom-beta";
            publicOrigin = "https://beta.example.test";
            access.audience = if fault == "audience" then "alpha" else "beta";
          };
        };
      };
    } ];
  }).config;
  good = configFor "none";
  failures = fault: map (a: a.message) (builtins.filter
    (a: !a.assertion && lib.hasPrefix "services.nest" a.message)
    (configFor fault).assertions);
  service = name:
    let
      s = good.systemd.services."nest-${name}";
      user = s.serviceConfig.User;
    in {
      inherit (s) serviceConfig description after wants wantedBy environment;
      inherit (good.users.users.${user}) group isSystemUser;
      hasGroup = builtins.hasAttr user good.users.groups;
    };
in {
  package = good.services.nest.package.outPath;
  installed = builtins.any (p: p.outPath == storePath) good.environment.systemPackages;
  assertions = lib.genAttrs [ "none" "ports" "user" "audience" "members" ] failures;
  inherit (good.services.nest) instances timeZone access users;
  services = lib.genAttrs [ "alpha" "beta" ] service;
}
