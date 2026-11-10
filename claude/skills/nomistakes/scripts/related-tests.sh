#!/bin/bash
# nomistakes: find the tests related to the changed files.
#
#   related-tests.sh [-C dir] BASE TREE
#
# For each changed source file (BASE -> TREE), finds the test files that match it by name
# (Foo.swift -> FooTests.swift, foo.ts -> foo.test.ts, foo.dart -> foo_test.dart, ...) or
# that mention a type it declares. Prints:
#   SOURCE <path> -> <test file>, ... | none
#   TESTFILE <path> SUITES <Name>,...        (suite/class names declared in that test file)
# Changed test files are always listed as TESTFILE.
set -o pipefail

if [ "${1:-}" = "-C" ]; then cd "$2" || exit 2; shift 2; fi
base=${1:?"usage: related-tests.sh [-C dir] BASE TREE"}
tree=${2:?"usage: related-tests.sh [-C dir] BASE TREE"}
cd "$(git rev-parse --show-toplevel)" || exit 2

code_re='\.(swift|m|mm|h|c|cc|cpp|kt|java|cs|fs|ts|tsx|js|jsx|mjs|dart|py|rb|go|rs)$'
is_test() {
  [[ $1 =~ (^|/)(Tests?|tests?|__tests__|[Ss]pecs?|[A-Za-z0-9]*Tests)/ ]] ||
    [[ $1 =~ (Tests?|Spec|_test|\.test|\.spec)\.[A-Za-z]+$ ]] || [[ $1 =~ (^|/)test_[^/]+$ ]]
}

all_tests=$(git ls-tree -r --name-only "$tree" | grep -E "$code_re" | while IFS= read -r f; do is_test "$f" && printf '%s\n' "$f"; done)
changed=$(git -c core.quotePath=false diff --name-only -M "$base" "$tree" -- . ':(exclude,glob).claude/**' | grep -E "$code_re")

related=""
while IFS= read -r f; do
  [ -n "$f" ] || continue
  if is_test "$f"; then related+="$f"$'\n'; continue; fi
  b=$(basename "$f"); stem=${b%.*}; flat=${stem//+/}
  hits=$(printf '%s\n' "$all_tests" | awk -v s="$stem" -v f="$flat" '
    { n = $0; sub(/.*\//, "", n); sub(/\.[^.]+$/, "", n) }
    n == f "Tests" || n == f "Test" || n == f "Spec" || n == "Test" f || n == s ".test" || n == s ".spec" || n == s "_test" || n == "test_" s { print }')
  # Tests that mention a type this file declares (names of 4+ characters).
  names=$(git show "$tree:$f" 2>/dev/null | grep -oE '(class|struct|enum|actor|protocol|extension|interface|record|object)[[:space:]]+[A-Z][A-Za-z0-9_]{3,}' | awk '{ print $2 }' | sort -u | head -20 | paste -sd '|' -)
  if [ -n "$names" ]; then
    refs=$(git grep -l -w -E "$names" "$tree" -- 2>/dev/null | sed "s/^$tree://" | while IFS= read -r t; do is_test "$t" && [ "$t" != "$f" ] && printf '%s\n' "$t"; done)
    hits=$(printf '%s\n%s\n' "$hits" "$refs" | grep -v '^$' | sort -u)
  fi
  if [ -n "$hits" ]; then
    echo "SOURCE $f -> $(printf '%s\n' "$hits" | paste -sd ',' - | sed 's/,/, /g')"
    related+="$hits"$'\n'
  else
    echo "SOURCE $f -> none"
  fi
done <<< "$changed"

printf '%s' "$related" | grep -v '^$' | sort -u | while IFS= read -r t; do
  suites=$(git show "$tree:$t" 2>/dev/null | grep -oE '(struct|class|actor|object)[[:space:]]+[A-Za-z0-9_]+(Tests?|Specs?|Suite)\b' | awk '{ print $2 }' | sort -u | paste -sd ',' -)
  echo "TESTFILE $t SUITES ${suites:-(none: filter by file)}"
done
