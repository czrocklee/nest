#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  bazel) test "$CC" = gcc; gcc -dumpfullversion | grep -Fx 16.2.0 ;;
  bazel-clang) test "$CC" = clang; clang --version | grep -F 'clang version 23.1.3' ;;
  *) exit 2 ;;
esac
bazel --version | grep -F 'bazel 9.2.0'
printf '#include <version>\n' | "$CXX" -std=c++26 -x c++ -dM -E - | grep -Fx '#define _GLIBCXX_RELEASE 16'
file="$RUNNER_TEMP/$1.json"
bazel aquery 'mnemonic("Cpp(Compile|Link)", //...)' --output=jsonproto > "$file"
python3 -IB - "$file" "$(command -v "$CC")" <<'PY'
from collections import Counter
import json, sys
with open(sys.argv[1]) as f:
    actions = json.load(f)['actions']
counts = Counter(a['mnemonic'] for a in actions)
print(counts, sys.argv[2])
assert counts == {'CppCompile': 47, 'CppLink': 6}
for act in actions:
    args = act['arguments']
    assert args[0] == sys.argv[2], args[0]
    if act['mnemonic'] == 'CppCompile':
        assert [s for s in args if s.startswith('-std=')][-1] == '-std=c++26'
        assert not any('CPPHTTPLIB_USE_NON_BLOCKING_GETADDRINFO' in s for s in args)
PY
bazel test --jobs=3 --nocache_test_results //...
grep '1336 assertions in 106 test cases' bazel-testlogs/core_tests/test.log
grep '624 assertions in 47 test cases' bazel-testlogs/app_tests/test.log
grep 'pass 154' bazel-testlogs/web_tests/test.log
checks=$(grep -c '^PASS ' bazel-testlogs/cli/test.log)
echo "CLI checks: $checks"
test "$checks" = 483
