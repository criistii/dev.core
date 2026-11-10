#!/bin/bash
# nomistakes: snapshot the working tree (tracked + untracked files, honouring .gitignore)
# as a git tree object, without touching the real index or the working tree.
#
#   snapshot.sh [-C dir]                          print the current tree hash
#   snapshot.sh [-C dir] --ref NAME [TREE]        also keep it as refs/worktree/nomistakes/NAME
#                                                 (a commit on top of HEAD); prints the tree hash
#   snapshot.sh [-C dir] --check TREE             print SAME, or "CHANGED <now>" + the paths that differ
#   snapshot.sh [-C dir] --revert A B [path...]   undo the change A -> B in the working tree
#   snapshot.sh [-C dir] --apply A B [path...]    redo the change A -> B in the working tree
#
# --revert/--apply touch only the working tree (never the index) and fail without
# changing anything if the patch no longer applies.
set -euo pipefail

if [ "${1:-}" = "-C" ]; then cd "$2"; shift 2; fi
cd "$(git rev-parse --show-toplevel)"

patch=""
trap '[ -z "$patch" ] || rm -f "$patch"' EXIT

# Usually runs inside $(...), where EXIT traps don't fire, so it cleans up itself.
tree_now() {
  local idx out
  idx=$(mktemp "${TMPDIR:-/tmp}/nomistakes-index.XXXXXX")
  # Start from a copy of the real index so unchanged files aren't rehashed.
  cp "$(git rev-parse --git-path index)" "$idx" 2>/dev/null || rm -f "$idx"
  GIT_INDEX_FILE="$idx" git add -A || { rm -f "$idx"; return 1; }
  out=$(GIT_INDEX_FILE="$idx" git write-tree) || { rm -f "$idx"; return 1; }
  rm -f "$idx"
  echo "$out"
}

case "${1:-}" in
  "")
    tree_now
    ;;
  --ref)
    name=${2:?"--ref needs a NAME"}
    tree=${3:-$(tree_now)}
    commit=$(git commit-tree "$tree" -p HEAD -m "nomistakes $name")
    git update-ref "refs/worktree/nomistakes/$name" "$commit"
    echo "$tree"
    ;;
  --check)
    want=${2:?"--check needs a TREE"}
    now=$(tree_now)
    if [ "$now" = "$want" ]; then
      echo SAME
    else
      echo "CHANGED $now"
      git -c core.quotePath=false diff-tree -r --name-only "$want" "$now"
    fi
    ;;
  --revert|--apply)
    mode=$1
    a=${2:?"$mode needs A B"}
    b=${3:?"$mode needs A B"}
    shift 3
    patch=$(mktemp "${TMPDIR:-/tmp}/nomistakes-patch.XXXXXX")
    # Plumbing diff: no textconv, no external diff driver, so the patch always applies.
    git diff-tree -p --binary "$a" "$b" -- "$@" >"$patch"
    if [ ! -s "$patch" ]; then
      echo "EMPTY (no difference between the two trees for these paths)"
      exit 0
    fi
    if [ "$mode" = --revert ]; then
      git apply -R --whitespace=nowarn "$patch"
    else
      git apply --whitespace=nowarn "$patch"
    fi
    echo OK
    ;;
  *)
    echo "usage: snapshot.sh [-C dir] [--ref NAME [TREE] | --check TREE | --revert A B [path...] | --apply A B [path...]]" >&2
    exit 2
    ;;
esac
