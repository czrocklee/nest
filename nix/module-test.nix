{
  nest,
  system,
}: let
  inherit (nest.inputs.nixpkgs) lib;
  systemFor = origin:
    lib.nixosSystem {
      inherit system;
      modules = [
        nest.nixosModules.default
        {
          system.stateVersion = "26.05";
          services.nest = {
            enable = true;
            access.teamDomain = "household.cloudflareaccess.com";
            users."member@example.test" = "A";
            instances = {
              alpha = {
                port = 8470;
                healthPort = 9470;
                publicOrigin = "https://nest.example.test";
                access.audience = "alpha";
              };
              beta = {
                port = 8471;
                healthPort = 9471;
                publicOrigin = origin;
                access.audience = "beta";
              };
            };
          };
        }
      ];
    };
  distinct = systemFor "https://nest.example.test:8443";
  duplicate = systemFor "https://nest.example.test";
  failures = system:
    map (a: a.message) (builtins.filter
      (a: !a.assertion && lib.hasPrefix "services.nest" a.message)
      system.config.assertions);
  options = distinct.options.services.nest.instances.type.getSubOptions [];
  accepts = options.publicOrigin.type.check;
  label = lib.concatStrings (lib.replicate 63 "a");
  longest = "https://${label}.${label}.${label}.${builtins.substring 2 61 label}";
  valid = [
    "https://localhost:1"
    "https://123.nest-2.test"
    "https://127.0.0.1:65535"
    "https://0.1.10.255"
    longest
  ];
  invalid = [
    "http://nest.example.test"
    "https://"
    "https://nest.example.test/"
    "https://Nest.test"
    "https://a..b"
    "https://-nest.test"
    "https://nest-.test"
    "https://127.1"
    "https://2130706433"
    "https://127.00.0.1"
    "https://256.0.0.1"
    "https://1.2.3.4.5"
    "https://nest.1:8443"
    "https://nest.0x"
    "https://nest.0xff"
    "https://${label}a.test"
    "${longest}a"
    "https://nest.test:443"
    "https://nest.test:08443"
    "https://nest.test:65536"
  ];
in
  assert failures distinct == [];
  assert builtins.length (failures duplicate) == 1 && lib.hasInfix "publicOrigin" (builtins.head (failures duplicate));
  assert builtins.all accepts valid;
  assert builtins.filter accepts invalid == []; true
