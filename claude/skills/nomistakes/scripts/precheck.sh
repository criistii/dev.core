#!/bin/bash
# nomistakes: cheap, deterministic checks on the change set (HEAD -> TREE) that apply
# to every repo. Repo-specific prechecks live in the repo's .claude/nomistakes.md.
#
#   precheck.sh [-C dir] TREE
#
# Prints one line per issue:  SEVERITY|path[:line]|message
# then a last line:           PRECHECK: N issue(s)
# A matched secret is never printed, only its location.
set -uo pipefail

if [ "${1:-}" = "-C" ]; then cd "$2" || exit 2; shift 2; fi
tree=${1:?"usage: precheck.sh [-C dir] TREE"}
cd "$(git rev-parse --show-toplevel)" || exit 2

count=0
emit() { printf '%s|%s|%s\n' "$1" "$2" "$3"; count=$((count + 1)); }

added=$(mktemp "${TMPDIR:-/tmp}/nomistakes-added.XXXXXX")
trap 'rm -f "$added"' EXIT

git_diff() { git -c core.quotePath=false diff --no-color --no-ext-diff --no-textconv "$@"; }

# 1. Files that should never be committed. At most 3 lines per kind.
n_os=0; n_build=0
while IFS= read -r p; do
  case "$p" in
    .env|*/.env|.env.*|*/.env.*)
      case "$p" in
        *.example|*.sample|*.template|*.dist) ;;
        *) emit P0 "$p" "environment file: likely holds secrets; add it to .gitignore" ;;
      esac ;;
    .DS_Store|*/.DS_Store|xcuserdata/*|*/xcuserdata/*|*.xcuserstate)
      n_os=$((n_os + 1))
      [ "$n_os" -le 3 ] && emit P2 "$p" "editor/OS file: add it to .gitignore instead of committing it" ;;
    DerivedData/*|*/DerivedData/*|.build/*|*/.build/*|node_modules/*|*/node_modules/*|bin/Debug/*|*/bin/Debug/*|bin/Release/*|*/bin/Release/*|obj/*|*/obj/*|__pycache__/*|*/__pycache__/*|*.pyc|.dart_tool/*|*/.dart_tool/*)
      n_build=$((n_build + 1))
      [ "$n_build" -le 3 ] && emit P2 "$p" "build output: add it to .gitignore instead of committing it" ;;
  esac
done < <(git_diff --name-only --diff-filter=AMRC HEAD "$tree")
[ "$n_os" -gt 3 ] && emit P2 "(more)" "$((n_os - 3)) more editor/OS files"
[ "$n_build" -gt 3 ] && emit P2 "(more)" "$((n_build - 3)) more build-output files"

# 2. Large files (over 1 MB) added or changed.
while IFS=$'\t' read -r size p; do
  [ -n "$size" ] && [ "$size" -gt 1048576 ] && emit P2 "$p" "large file ($((size / 1048576)) MB): is it meant to be in git?"
done < <(
  git_diff --raw --no-abbrev --diff-filter=AMRC HEAD "$tree" |
    awk -F'\t' '{ split($1, a, " "); print a[4] "\t" $NF }' |
    while IFS=$'\t' read -r blob p; do
      [ "$blob" = "0000000000000000000000000000000000000000" ] && continue
      printf '%s\t%s\n' "$(git cat-file -s "$blob" 2>/dev/null)" "$p"
    done
)

# 3. Added lines: path<TAB>line<TAB>text
git_diff -U0 HEAD "$tree" |
  awk '
    /^\+\+\+ / { p = substr($0, 5); sub(/^b\//, "", p); next }
    /^@@/      { s = $0; sub(/^@@ -[0-9,]+ \+/, "", s); split(s, a, /[, ]/); n = a[1] + 0; next }
    /^\+/      { printf "%s\t%d\t%s\n", p, n, substr($0, 2); n++; next }
  ' >"$added"

# 3a. Merge conflict markers.
while IFS=$'\t' read -r p n _; do
  emit P0 "$p:$n" "merge conflict marker"
done < <(grep -E $'\t''(<<<<<<<|>>>>>>>)( |$)' "$added")

# 3b. Strings that look like credentials (value not shown).
secret_re='-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|(^|[^A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}|(^|[^A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}|(^|[^A-Za-z0-9_-])sk-(proj-)?[A-Za-z0-9_-]{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}'
while IFS=$'\t' read -r p n _; do
  emit P0 "$p:$n" "looks like a credential or API key (value not shown): move it out of the code"
done < <(cut -f3- "$added" | grep -nE -e "$secret_re" | cut -d: -f1 | while read -r i; do sed -n "${i}p" "$added"; done)

echo "PRECHECK: $count issue(s)"
