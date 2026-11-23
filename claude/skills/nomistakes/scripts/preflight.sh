#!/bin/bash
# nomistakes: everything before the review, in one call.
#
#   preflight.sh [--full] [--lite] [--scratch DIR] [--cwd DIR] [--no-config]
#
#   --full       review every changed file, not only the ones changed since the last run
#   --lite       prepare a lite run: wider diff context, no baseline build, and a LITE line
#                saying whether the change is small and safe enough for it
#   --scratch    the session's scratchpad (used when .git/ is outside the working directory)
#   --cwd        the session's working directory (default: $PWD)
#   --no-config  run without .claude/nomistakes.md (the user declined to create one)
#
# Prints "KEY: value" lines for the main session, ending with one STATUS line:
#   go | ask-size: <why> | unchanged | docs-only | nothing | noconfig | stop: <why>
# Side effects: refs/worktree/nomistakes/before and <git-dir>/nomistakes/run/ (a copy of
# the workflow and checklists, context.md, build.sh). It never touches the index or the
# working tree; a fast baseline build may write its usual build output.
set -o pipefail

S=$(cd "$(dirname "$0")/.." && pwd)
SESSION_CWD=$PWD
full=0
lite=0
scratch=""
noconfig=0
while [ $# -gt 0 ]; do
  case "$1" in
    --full) full=1 ;;
    --lite) lite=1 ;;
    --scratch) scratch=$2; shift ;;
    --cwd) SESSION_CWD=$2; shift ;;
    --no-config) noconfig=1 ;;
    *) echo "STATUS: stop: unknown option $1"; exit 0 ;;
  esac
  shift
done

say() { printf '%s: %s\n' "$1" "$2"; }
finish() { say STATUS "$1"; exit 0; }
gdiff() { git -c core.quotePath=false diff --no-color --no-ext-diff --no-textconv "$@"; }

# --- repository state -------------------------------------------------------------------
ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || finish "stop: not inside a git repository"
cd "$ROOT" || finish "stop: cannot enter $ROOT"
HEADSHA=$(git rev-parse --verify -q HEAD) || finish "stop: the repository has no commits yet"
BRANCH=$(git rev-parse --abbrev-ref HEAD)
for p in MERGE_HEAD rebase-merge rebase-apply CHERRY_PICK_HEAD REVERT_HEAD; do
  [ -e "$(git rev-parse --git-path "$p")" ] && finish "stop: a merge, rebase, cherry-pick or revert is in progress ($p)"
done
[ -n "$(git diff --name-only --diff-filter=U)" ] && finish "stop: there are unmerged paths"
GITDIR=$(git rev-parse --path-format=absolute --git-path nomistakes)
RUN="$GITDIR/run"
mkdir -p "$GITDIR"
say SKILL_DIR "$S"
say ROOT "$ROOT"
say HEADSHA "$HEADSHA"
say BRANCH "$BRANCH"

# --- config -----------------------------------------------------------------------------
CONFIG="$ROOT/.claude/nomistakes.md"
if [ ! -f "$CONFIG" ]; then
  [ $noconfig = 1 ] || finish noconfig
  CONFIG=""
fi
say CONFIG "${CONFIG:-none}"

BUILD=""; LIMIT=570; MAXLINES=1500; MAXFILES=30; TINYMAX=40; LITEMAX=80
SKIPS=(); PRECHECKS=(); EXTRAS=(); TESTROWS=(); NEVER=(); SENSITIVE=()
if [ -n "$CONFIG" ]; then
  while IFS=$'\t' read -r k v rest; do
    case "$k" in
      build) BUILD=$v ;;
      limit) LIMIT=$v ;;
      skip) SKIPS+=("$v") ;;
      precheck) PRECHECKS+=("$v") ;;
      extra) EXTRAS+=("$v"$'\t'"$rest") ;;
      maxlines) MAXLINES=$v ;;
      maxfiles) MAXFILES=$v ;;
      tiny) TINYMAX=$v ;;
      lite) LITEMAX=$v ;;
      testrow) TESTROWS+=("$v") ;;
      never) NEVER+=("$v") ;;
      sensitive) SENSITIVE+=("$v") ;;
    esac
  done < <(awk '
    function ticks(line,    out, s) {   # every `...` item on the line, tab-separated
      out = ""
      while (match(line, /`[^`]+`/)) {
        s = substr(line, RSTART + 1, RLENGTH - 2)
        out = out (out == "" ? "" : "\t") s
        line = substr(line, RSTART + RLENGTH)
      }
      return out
    }
    /^## /  { sec = tolower($0); sub(/^## */, "", sec); next }
    /^<!--/ { next }
    sec ~ /^build/ && /^- *command:/ { t = ticks($0); split(t, a, "\t"); print "build\t" a[1]; next }
    sec ~ /^build/ && /^- *also/ {
      n = index($0, "→"); if (n == 0) n = index($0, "->")
      if (n > 0) { g = ticks(substr($0, 1, n - 1)); c = ticks(substr($0, n)); split(c, cc, "\t"); print "extra\t" cc[1] "\t" g }
      next
    }
    sec ~ /^build/ && /time limit/ { if (match($0, /[0-9]+/)) print "limit\t" substr($0, RSTART, RLENGTH); next }
    sec ~ /^skip/ { t = ticks($0); if (t != "") { n = split(t, a, "\t"); for (i = 1; i <= n; i++) print "skip\t" a[i] }; next }
    sec ~ /^sensitive/ { t = ticks($0); if (t != "") { n = split(t, a, "\t"); for (i = 1; i <= n; i++) print "sensitive\t" a[i] }; next }
    sec ~ /^prechecks/ && /^- *`/ { t = ticks($0); split(t, a, "\t"); print "precheck\t" a[1]; next }
    sec ~ /^limits/ && /max diff/ {
      if (match($0, /[0-9]+/)) {
        print "maxlines\t" substr($0, RSTART, RLENGTH)
        rest = substr($0, RSTART + RLENGTH)
        if (match(rest, /[0-9]+/)) print "maxfiles\t" substr(rest, RSTART, RLENGTH)
      }
      next
    }
    sec ~ /^limits/ && /tiny/ { if (match($0, /[0-9]+/)) print "tiny\t" substr($0, RSTART, RLENGTH); next }
    sec ~ /^limits/ && /lite/ { if (match($0, /[0-9]+/)) print "lite\t" substr($0, RSTART, RLENGTH); next }
    sec ~ /^tests/ && /^\|/ && !/^\| *-/ && !/^\| *name *\|/ { print "testrow\t" $0; next }
    sec ~ /^never use/ && /^- / { print "never\t" substr($0, 3); next }
  ' "$CONFIG")
fi
case "$BUILD" in none|None|NONE|-) BUILD="" ;; esac

# --- snapshot and scope -----------------------------------------------------------------
BEFORE=$("$S/scripts/snapshot.sh" --ref before) || finish "stop: could not snapshot the working tree"
say BEFORE "$BEFORE"

PATHSPEC=(. ':(exclude,glob).claude/**')
for g in "${SKIPS[@]}"; do PATHSPEC+=(":(exclude,glob)$g"); done

FILES=(); BLOBS=(); RENAMES=()   # RENAMES holds "new<TAB>old"
while IFS=$'\t' read -r meta p1 p2; do
  [ -n "$meta" ] || continue
  set -- $meta
  FILES+=("${p2:-$p1}")
  BLOBS+=("$4")
  [ -n "$p2" ] && RENAMES+=("$p2"$'\t'"$p1")
done < <(gdiff --raw --no-abbrev -M "$HEADSHA" "$BEFORE" -- "${PATHSPEC[@]}")
[ ${#FILES[@]} -gt 0 ] || finish nothing
say FILES "${#FILES[@]} ($(gdiff --shortstat -M "$HEADSHA" "$BEFORE" -- "${PATHSPEC[@]}" | sed 's/^ *//'))"

# Files whose current version was already reviewed by an earlier run are skipped.
LAST="$GITDIR/last-run.json"
FOCUS=()
if [ $full = 0 ] && [ -f "$LAST" ]; then
  say LAST_RUN "$(perl -MJSON::PP -e 'local $/; my $j = eval { decode_json(<STDIN>) } || {}; printf "%s, verdict %s", $j->{date} // "?", $j->{verdict} // "?"' < "$LAST")"
  while IFS= read -r p; do FOCUS+=("$p"); done < <(
    {
      perl -MJSON::PP -e 'local $/; my $j = eval { decode_json(<STDIN>) } || {}; my $r = $j->{reviewed} || {}; print "R\t$_\t$r->{$_}\n" for keys %$r' < "$LAST"
      for i in "${!FILES[@]}"; do printf 'C\t%s\t%s\n' "${FILES[$i]}" "${BLOBS[$i]}"; done
    } | awk -F'\t' '$1 == "R" { r[$2] = $3; next } !($2 in r) || r[$2] != $3 { print $2 }'
  )
else
  FOCUS=("${FILES[@]}")
fi
SKIPPED=$(( ${#FILES[@]} - ${#FOCUS[@]} ))
if [ ${#FOCUS[@]} -eq 0 ]; then
  [ -f "$GITDIR/last-report.md" ] && say LAST_REPORT "$GITDIR/last-report.md"
  finish unchanged
fi

code=0
for f in "${FOCUS[@]}"; do
  case "$f" in *.md|*.markdown|*.txt|*.rst|docs/*|*/docs/*|LICENSE*|CHANGELOG*) ;; *) code=1; break ;; esac
done
[ $code = 1 ] || finish docs-only

in_focus() { local x; for x in "${FOCUS[@]}"; do [ "$x" = "$1" ] && return 0; done; return 1; }
DIFFPATHS=("${FOCUS[@]}")
for r in "${RENAMES[@]}"; do in_focus "${r%%$'\t'*}" && DIFFPATHS+=("${r#*$'\t'}"); done

stat=$(gdiff --shortstat -M "$HEADSHA" "$BEFORE" -- "${DIFFPATHS[@]}")
ins=$(printf '%s' "$stat" | sed -nE 's/.* ([0-9]+) insertion.*/\1/p')
del=$(printf '%s' "$stat" | sed -nE 's/.* ([0-9]+) deletion.*/\1/p')
lines=$(( ${ins:-0} + ${del:-0} ))
note=""
[ $SKIPPED -gt 0 ] && note="; $SKIPPED file(s) unchanged since the last run are skipped"
say FOCUS "${#FOCUS[@]} file(s), $lines changed line(s)$note"
TINY=no
[ "$lines" -le "$TINYMAX" ] && TINY=yes
say TINY "$TINY"

# Files under review that match the config's Sensitive paths get the security checklist.
hits=()
for f in "${FOCUS[@]}"; do
  for g in "${SENSITIVE[@]}"; do [[ $f == $g ]] && { hits+=("$f"); break; }; done
done
if [ ${#hits[@]} -gt 0 ]; then
  more=""
  [ ${#hits[@]} -gt 3 ] && more=" and $(( ${#hits[@]} - 3 )) more"
  say SECURITY "yes ($(printf '%s\n' "${hits[@]}" | head -3 | paste -sd ',' - | sed 's/,/, /g')$more)"
else
  say SECURITY no
fi

if [ $lite = 1 ]; then
  if [ "$lines" -gt "$LITEMAX" ]; then say LITE "escalate ($lines changed lines; lite covers up to $LITEMAX)"
  elif [ ${#hits[@]} -gt 0 ]; then say LITE "escalate (touches sensitive paths)"
  else say LITE ok; fi
fi

SIZE=go
[ "$lines" -gt "$MAXLINES" ] && SIZE="ask-size: $lines changed lines (limit $MAXLINES)"
[ ${#FOCUS[@]} -gt "$MAXFILES" ] && SIZE="ask-size: ${#FOCUS[@]} files (limit $MAXFILES)"

# --- stage: workflow copy, checklists, context, build script ---------------------------
rm -rf "$RUN"
mkdir -p "$RUN"
cp -R "$S/workflow.js" "$S/lenses" "$RUN/"
case "$RUN/" in
  "$SESSION_CWD"/*) WF="$RUN/workflow.js" ;;
  *)
    if [ -n "$scratch" ] && mkdir -p "$scratch/nomistakes" && cp "$S/workflow.js" "$scratch/nomistakes/workflow.js"; then
      WF="$scratch/nomistakes/workflow.js"
    else
      WF=INLINE
    fi ;;
esac
say WORKFLOW "$WF"
say LENSDIR "$RUN/lenses"

CTX="$RUN/context.md"
{
  printf '# nomistakes context\n\nRepository %s, branch %s, HEAD %s, snapshot %s.\n\n' "$ROOT" "$BRANCH" "${HEADSHA:0:12}" "${BEFORE:0:12}"
  printf '## Files to review (%d)\n' "${#FOCUS[@]}"
  printf -- '- %s\n' "${FOCUS[@]}"
  if [ $SKIPPED -gt 0 ]; then
    printf '\n## Also changed, reviewed in an earlier run and unchanged since (context only; do not review)\n'
    for f in "${FILES[@]}"; do in_focus "$f" || printf -- '- %s\n' "$f"; done
  fi
  ctxn=20
  [ $lite = 1 ] && ctxn=40   # one agent, small budget: more context up front, fewer reads
  printf '\n## Diff of the files to review (frozen snapshot, %d lines of context)\n```diff\n' "$ctxn"
  gdiff -M -U$ctxn "$HEADSHA" "$BEFORE" -- "${DIFFPATHS[@]}"
  printf '```\n'
} > "$CTX"
say CONTEXT "$CTX"
say CONTEXT_LINES "$(wc -l < "$CTX" | tr -d ' ')"

BUILDCMD=$BUILD
for e in "${EXTRAS[@]}"; do
  cmd=${e%%$'\t'*}
  IFS=$'\t' read -r -a garr <<< "${e#*$'\t'}"
  hit=0
  for g in "${garr[@]}"; do for f in "${FILES[@]}"; do [[ $f == $g ]] && { hit=1; break 2; }; done; done
  [ $hit = 1 ] && BUILDCMD="${BUILDCMD:+$BUILDCMD && }($cmd)"
done
[ "$LIMIT" -gt 570 ] 2>/dev/null && LIMIT=570
if [ -n "$BUILDCMD" ]; then
  printf '#!/bin/bash\n# Build command from .claude/nomistakes.md (written by preflight.sh)\ncd "%s" || exit 2\n%s\n' "$ROOT" "$BUILDCMD" > "$RUN/build.sh"
  say BUILD "$BUILDCMD"
  say BUILD_SCRIPT "$RUN/build.sh"
  say BUILD_LIMIT "$LIMIT"
else
  say BUILD none
fi

# Baseline build: run it here when it's quick, otherwise the workflow runs it in parallel
# with the review. "Quick" = the last run's baseline took <= 30 s, or (first run) the
# command isn't one of the known slow toolchains.
BASELINE=none
if [ $lite = 1 ]; then
  BASELINE="skipped (lite: the test run builds)"
elif [ -n "$BUILDCMD" ]; then
  BASELINE=parallel
  last_build=""
  [ -f "$GITDIR/history.jsonl" ] && last_build=$(tail -n 1 "$GITDIR/history.jsonl" | perl -MJSON::PP -ne 'my $j = eval { decode_json($_) } || {}; print $j->{buildSeconds} // ""')
  if [ -n "$last_build" ]; then
    [ "$last_build" -le 30 ] && BASELINE=inline
  elif ! printf '%s' "$BUILDCMD" | grep -Eq 'xcodebuild|dotnet|flutter|gradle|mvn|msbuild'; then
    BASELINE=inline
  fi
fi
if [ "$BASELINE" = inline ]; then
  out=$("$S/scripts/run.sh" -C "$ROOT" "$LIMIT" -- bash "$RUN/build.sh")
  res=$(printf '%s\n' "$out" | sed -nE 's/^RESULT: ([a-z]+) \(exit -?[0-9]+, ([0-9]+)s\)$/\1 \2/p')
  set -- $res
  printf '{"result":"%s","seconds":%s}\n' "${1:-unknown}" "${2:-0}" > "$RUN/baseline.json"
  say BASELINE "${1:-unknown}, ${2:-?}s (built here)"
  [ "$1" = ok ] || printf '%s\n' "$out" | sed -n '/^--- first errors ---$/,/^--- last lines ---$/p' | sed '1d;$d' | head -5 | sed 's/^/BASELINE_ERROR: /'
else
  say BASELINE "$BASELINE"
fi

# --- prechecks, staging, config sections, ledger ---------------------------------------
{
  "$S/scripts/precheck.sh" "$BEFORE"
  for c in "${PRECHECKS[@]}"; do (cd "$ROOT" && bash -c "$c") 2>&1; done
} | grep -E '^(P[0-3]|minor)\|' | sed 's/^/PRECHECK: /'

ps=$(git status --porcelain | awk 'substr($0, 1, 1) ~ /[MADRC]/ && substr($0, 2, 1) ~ /[MD]/ { print substr($0, 4) }' | paste -sd ',' - | sed 's/,/, /g')
say PARTIALLY_STAGED "${ps:-none}"
for n in "${NEVER[@]}"; do say NEVER_USE "$n"; done
for t in "${TESTROWS[@]}"; do say TESTROW "$t"; done

LEDGER="$GITDIR/ledger.json"
if [ -f "$LEDGER" ]; then
  say LEDGER "$(perl -MJSON::PP -e '
    my %keep = map { $_ => 1 } @ARGV; local $/;
    my $l = eval { decode_json(<STDIN>) } || []; $l = [] unless ref $l eq "ARRAY";
    print JSON::PP->new->canonical->encode([ grep { ref $_ eq "HASH" && $keep{$_->{path} // ""} } @$l ])' "${FILES[@]}" < "$LEDGER")"
else
  say LEDGER "[]"
fi

finish "$SIZE"
