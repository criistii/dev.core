#!/bin/bash
# nomistakes: which changed lines do the tests actually run?
#
#   diff-coverage.sh [-C dir] BASE TREE [--xcresult PATH]... [--swiftpm PKGDIR]... [--lcov FILE]...
#
# BASE..TREE is the change (HEADSHA and the current snapshot). Coverage comes from:
#   --xcresult  a result bundle from `xcodebuild test -enableCodeCoverage YES -resultBundlePath PATH`
#   --swiftpm   a package directory after `swift test --enable-code-coverage`
#   --lcov      an lcov file (Jest/Vitest --coverage, coverlet, llvm-cov export -format=lcov)
# Only changed lines of non-test source files count, and only lines the coverage data calls
# executable. Prints:
#   COVERAGE: N of M changed executable lines run by tests (P%)
#   FILE <path> <covered>/<changed> uncovered <ranges>
#   CODE <path>:<range> followed by the uncovered lines, indented (at most 12 per range)
#   NODATA <path>            changed source file the coverage data doesn't include
set -o pipefail

if [ "${1:-}" = "-C" ]; then cd "$2" || exit 2; shift 2; fi
base=${1:?"usage: diff-coverage.sh [-C dir] BASE TREE [--xcresult P] [--swiftpm DIR] [--lcov F]"}
tree=${2:?"usage: diff-coverage.sh [-C dir] BASE TREE [--xcresult P] [--swiftpm DIR] [--lcov F]"}
shift 2
ROOT=$(git rev-parse --show-toplevel) || exit 2
cd "$ROOT" || exit 2
ROOTN=$(pwd -P); ROOTN=${ROOTN#/private}
XCR=(); SPM=(); LCOV=()
while [ $# -gt 0 ]; do
  case "$1" in
    --xcresult) XCR+=("$2"); shift ;;
    --swiftpm) SPM+=("$2"); shift ;;
    --lcov) LCOV+=("$2"); shift ;;
    *) echo "diff-coverage.sh: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

tmp=$(mktemp -d "${TMPDIR:-/tmp}/nomistakes-cov.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
rel() { local p=${1#/private}; case "$p" in "$ROOTN"/*) printf '%s\n' "${p#"$ROOTN"/}" ;; /*) printf '%s\n' "$p" ;; *) printf '%s\n' "$1" ;; esac; }

code_re='\.(swift|m|mm|c|cc|cpp|kt|java|cs|ts|tsx|js|jsx|mjs|dart|py|rb|go|rs)$'
is_test() {
  [[ $1 =~ (^|/)(Tests?|tests?|__tests__|[Ss]pecs?|[A-Za-z0-9]*Tests)/ ]] ||
    [[ $1 =~ (Tests?|Spec|_test|\.test|\.spec)\.[A-Za-z]+$ ]] || [[ $1 =~ (^|/)test_[^/]+$ ]]
}

# 1. Changed lines: path<TAB>line for added/modified lines of non-test source files.
git -c core.quotePath=false diff -U0 --no-color --no-ext-diff --no-textconv "$base" "$tree" -- . ':(exclude,glob).claude/**' |
  awk '
    /^\+\+\+ / { p = substr($0, 5); sub(/^b\//, "", p); next }
    /^@@/      { s = $0; sub(/^@@ -[0-9,]+ \+/, "", s); split(s, a, /[, ]/); n = a[1] + 0; next }
    /^\+/      { printf "%s\t%d\n", p, n; n++; next }
  ' | while IFS=$'\t' read -r p n; do
    [[ $p =~ $code_re ]] && ! is_test "$p" && printf '%s\t%s\n' "$p" "$n"
  done > "$tmp/changed"
[ -s "$tmp/changed" ] || { echo "COVERAGE: no changed source lines"; exit 0; }
cut -f1 "$tmp/changed" | sort -u > "$tmp/files"

# 2. Coverage records: path<TAB>line<TAB>count, for the changed files only.
: > "$tmp/cov"
for r in "${XCR[@]}"; do
  list=$(xcrun xccov view --archive --file-list "$r" 2>/dev/null) || { echo "WARN: no coverage in $r (was it run with -enableCodeCoverage YES?)"; continue; }
  while IFS= read -r f; do
    p=$(printf '%s\n' "$list" | awk -v f="/$f" 'length($0) >= length(f) && substr($0, length($0) - length(f) + 1) == f { print; exit }')
    [ -n "$p" ] || continue
    xcrun xccov view --archive --file "$p" "$r" 2>/dev/null |
      awk -v f="$f" 'match($0, /^ *[0-9]+: [0-9]+/) { split(substr($0, RSTART, RLENGTH), a, ": "); gsub(/ /, "", a[1]); print f "\t" a[1] "\t" a[2] }' >> "$tmp/cov"
  done < "$tmp/files"
done
lcov_records() {  # lcov on stdin -> records for changed files
  awk 'BEGIN { FS = "[:,]" } /^SF:/ { sf = substr($0, 4); next } /^DA:/ { print sf "\t" $2 "\t" $3 }' |
    while IFS=$'\t' read -r sf n c; do printf '%s\t%s\t%s\n' "$(rel "$sf")" "$n" "$c"; done |
    awk -F'\t' 'NR == FNR { want[$1] = 1; next } ($1 in want)' "$tmp/files" -
}
for d in "${SPM[@]}"; do
  prof="$d/.build/debug/codecov/default.profdata"
  bundle=$(ls -d "$d"/.build/debug/*PackageTests.xctest 2>/dev/null | head -1)
  [ -f "$prof" ] && [ -n "$bundle" ] || { echo "WARN: no coverage in $d (run swift test --enable-code-coverage there)"; continue; }
  bin="$bundle/Contents/MacOS/$(basename "$bundle" .xctest)"
  [ -f "$bin" ] || bin=$bundle
  xcrun llvm-cov export -format=lcov -instr-profile="$prof" "$bin" 2>/dev/null | lcov_records >> "$tmp/cov"
done
for l in "${LCOV[@]}"; do
  [ -f "$l" ] || { echo "WARN: no lcov file at $l"; continue; }
  lcov_records < "$l" >> "$tmp/cov"
done

# 3. Join and report. A line counts when the coverage data marks it executable.
awk -F'\t' '
  FILENAME == ARGV[1] { if (!($1 SUBSEP $2 in hit) || $3 + 0 > hit[$1, $2]) hit[$1, $2] = $3 + 0; has[$1] = 1; next }
  { ch[$1] = ch[$1] " " $2; order[++k] = $1 }
  END {
    for (i = 1; i <= k; i++) { f = order[i]; if (seenf[f]++) continue
      if (!(f in has)) { nodata[++nd] = f; continue }
      n = split(ch[f], ls, " "); tot = 0; cov = 0; un = ""
      for (j = 1; j <= n; j++) { l = ls[j]; if (!((f SUBSEP l) in hit)) continue; tot++; if (hit[f, l] > 0) cov++; else un = un " " l }
      if (tot == 0) continue
      T += tot; C += cov; out[++no] = f "\t" cov "\t" tot "\t" un
    }
    printf "SUMMARY\t%d\t%d\n", C, T
    for (i = 1; i <= no; i++) print "F\t" out[i]
    for (i = 1; i <= nd; i++) print "N\t" nodata[i]
  }' "$tmp/cov" "$tmp/changed" > "$tmp/result"

read -r _ C T < <(grep '^SUMMARY' "$tmp/result" | tr '\t' ' ')
if [ "${T:-0}" -eq 0 ]; then
  echo "COVERAGE: no coverage data for the changed lines"
else
  echo "COVERAGE: $C of $T changed executable lines run by tests ($(( C * 100 / T ))%)"
fi
code_lines=0
grep '^F' "$tmp/result" | while IFS=$'\t' read -r _ f cov tot un; do
  ranges=$(printf '%s\n' $un | awk 'NF { if (s == "") { s = $1; e = $1 } else if ($1 == e + 1) e = $1; else { printf "%s ", (s == e ? s : s "-" e); s = $1; e = $1 } } END { if (s != "") printf "%s", (s == e ? s : s "-" e) }')
  echo "FILE $f $cov/$tot${ranges:+ uncovered $ranges}"
  for r in $ranges; do
    [ "$code_lines" -ge 60 ] && { echo "CODE (more ranges not shown)"; break; }
    s=${r%-*}; e=${r#*-}
    [ "$(( e - s ))" -ge 12 ] && e=$(( s + 11 ))
    echo "CODE $f:$r"
    git show "$tree:$f" 2>/dev/null | sed -n "${s},${e}p" | awk -v n="$s" '{ printf "    %5d  %s\n", n++, $0 }'
    code_lines=$(( code_lines + e - s + 1 ))
  done
done
grep '^N' "$tmp/result" | cut -f2 | sed 's/^/NODATA /'
exit 0
