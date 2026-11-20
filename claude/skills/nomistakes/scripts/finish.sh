#!/bin/bash
# nomistakes: wrap up a run.
#
#   finish.sh --before TREE --verdict VERDICT [--mode review|report] [--partial]
#             [--agents N] [--tokens N] [--seconds N] [--build-seconds N]  < report-body.md
#   --tokens is the raw token count (the sum of the workflows' subagent_tokens), not thousands.
#
# Takes the final snapshot (refs/worktree/nomistakes/after), records which file versions
# were reviewed so the next run skips them while unchanged (not with --partial, i.e. when a
# lens or the verifier failed), appends to the run history, and saves the report.
# Prints the lines the report ends with: CHANGED, RESTAGE, UNDO, HISTORY.
set -o pipefail

S=$(cd "$(dirname "$0")/.." && pwd)
before=""; verdict=""; mode=review; partial=0; agents=0; tokens=0; seconds=0; bsecs=""
while [ $# -gt 0 ]; do
  case "$1" in
    --before) before=$2; shift ;;
    --verdict) verdict=$2; shift ;;
    --mode) mode=$2; shift ;;
    --partial) partial=1 ;;
    --agents) agents=$2; shift ;;
    --tokens) tokens=$2; shift ;;
    --seconds) seconds=$2; shift ;;
    --build-seconds) bsecs=$2; shift ;;
    *) echo "finish.sh: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$before" ] && [ -n "$verdict" ] || { echo "usage: finish.sh --before TREE --verdict VERDICT ..." >&2; exit 2; }
# --tokens is the raw subagent_tokens sum. A run with agents never spends under 1000, so
# a smaller number is almost certainly thousands ("253" for 253k): refuse before writing.
case "$tokens" in ''|*[!0-9]*) echo "finish.sh: --tokens must be a whole number of tokens, e.g. 253418" >&2; exit 2 ;; esac
if [ "${agents:-0}" -gt 0 ] && [ "$tokens" -lt 1000 ]; then
  echo "finish.sh: --tokens $tokens looks like thousands; pass the raw subagent_tokens sum (e.g. ${tokens}000 or the exact number). Nothing was written." >&2
  exit 2
fi

ROOT=$(git rev-parse --show-toplevel) || exit 2
cd "$ROOT" || exit 2
GITDIR=$(git rev-parse --path-format=absolute --git-path nomistakes)
mkdir -p "$GITDIR"
HEADSHA=$(git rev-parse HEAD)
AFTER=$("$S/scripts/snapshot.sh" --ref after) || exit 2
DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if [ -z "$bsecs" ] && [ -f "$GITDIR/run/baseline.json" ]; then
  bsecs=$(perl -MJSON::PP -e 'local $/; my $j = eval { decode_json(<STDIN>) } || {}; print $j->{seconds} // ""' < "$GITDIR/run/baseline.json")
fi

# Every changed path (vs HEAD) at its final version counts as reviewed.
if [ $partial = 0 ]; then
  git -c core.quotePath=false diff --raw --no-abbrev -M "$HEADSHA" "$AFTER" -- . ':(exclude,glob).claude/**' |
    perl -MJSON::PP -e '
      my ($date, $head, $before, $after, $verdict, $mode) = @ARGV;
      my %rev;
      while (<STDIN>) { chomp; my ($meta, @p) = split /\t/; my @m = split / /, $meta; $rev{$p[-1]} = $m[3]; }
      print JSON::PP->new->canonical->pretty->encode({ date => $date, head => $head, before => $before,
        after => $after, verdict => $verdict, mode => $mode, reviewed => \%rev });
    ' "$DATE" "$HEADSHA" "$before" "$AFTER" "$verdict" "$mode" > "$GITDIR/last-run.json.tmp" &&
    mv "$GITDIR/last-run.json.tmp" "$GITDIR/last-run.json"
fi

nfiles=$(git -c core.quotePath=false diff --name-only -M "$HEADSHA" "$AFTER" -- . ':(exclude,glob).claude/**' | wc -l | tr -d ' ')
perl -MJSON::PP -e '
  my %h; @h{qw(date head after verdict mode files agents tokens seconds buildSeconds)} = @ARGV;
  $h{$_} += 0 for qw(files agents tokens seconds);
  if ($h{buildSeconds} eq "") { delete $h{buildSeconds} } else { $h{buildSeconds} += 0 }
  print JSON::PP->new->canonical->encode(\%h), "\n";
' "$DATE" "$HEADSHA" "$AFTER" "$verdict" "$mode" "$nfiles" "$agents" "$tokens" "$seconds" "$bsecs" >> "$GITDIR/history.jsonl"

changed=$(git -c core.quotePath=false diff-tree -r --name-only "$before" "$AFTER" -- . ':(exclude,glob).claude/**')
staged=$(git -c core.quotePath=false diff --cached --name-only)
partially=$(git status --porcelain | awk 'substr($0, 1, 1) ~ /[MADRC]/ && substr($0, 2, 1) ~ /[MD]/ { print substr($0, 4) }')
restage=$( { printf '%s\n' "$changed" | grep -Fxf <(printf '%s\n' "$staged") ; printf '%s\n' "$partially"; } | grep -v '^$' | sort -u | paste -sd ',' - | sed 's/,/, /g')
history=$(perl -MJSON::PP -ne '
  my $j = eval { decode_json($_) } or next; $n++; $t += $j->{tokens} // 0; $s += $j->{seconds} // 0;
  END { printf "%d run(s) here, average %dk tokens and %d s per run", $n, $n ? $t / $n / 1000 : 0, $n ? $s / $n : 0 }
' "$GITDIR/history.jsonl")

{
  echo "AFTER: $AFTER"
  if [ -n "$changed" ]; then
    echo "CHANGED: $(printf '%s\n' "$changed" | paste -sd ',' - | sed 's/,/, /g')"
    echo "UNDO: $S/scripts/snapshot.sh --revert refs/worktree/nomistakes/before refs/worktree/nomistakes/after $(printf '%s\n' "$changed" | sed "s/'/'\\\\''/g; s/.*/'&'/" | paste -sd ' ' -)"
  else
    echo "CHANGED: none"
    echo "UNDO: none"
  fi
  echo "RESTAGE: ${restage:-none}"
  echo "HISTORY: $history"
} > "$GITDIR/finish.out"

# Save the report (stdin) with the lines above appended, then print those lines.
if [ ! -t 0 ]; then
  { cat; echo; cat "$GITDIR/finish.out"; } > "$GITDIR/last-report.md"
fi
cat "$GITDIR/finish.out"
