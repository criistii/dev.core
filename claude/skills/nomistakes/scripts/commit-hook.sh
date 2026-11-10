#!/bin/bash
# nomistakes: Claude Code PreToolUse hook (matcher: Bash).
# Before Claude runs `git commit`, warn when files about to be committed weren't reviewed by
# /nomistakes in their current version. It only warns: it never blocks or asks.
# Silent unless the repo has .claude/nomistakes.md. Installed in ~/.claude/settings.json.

input=$(cat)
case "$input" in *commit*) ;; *) exit 0 ;; esac

read_json() { printf '%s' "$input" | perl -MJSON::PP -e 'local $/; my $j = eval { decode_json(<STDIN>) } || {}; my $v = $j; $v = (ref $v eq "HASH" ? $v->{$_} : undef) for split /\./, $ARGV[0]; print $v // ""' "$1"; }
cmd=$(read_json tool_input.command)
cwd=$(read_json cwd)
printf '%s' "$cmd" | grep -Eq '(^|[;&|(]|[[:space:]])git([[:space:]]+-[Cc][[:space:]]+[^[:space:]]+)*[[:space:]]+commit([[:space:]]|$)' || exit 0

# Which repository: `cd DIR && ...` or `git -C DIR`, else the session's directory.
dir=${cwd:-$PWD}
d=$(printf '%s' "$cmd" | sed -nE 's/^[[:space:]]*cd[[:space:]]+"?([^"&;]+)"?[[:space:]]*(&&|;).*/\1/p' | sed 's/[[:space:]]*$//')
[ -n "$d" ] && dir=$d
c=$(printf '%s' "$cmd" | sed -nE 's/.*git[[:space:]]+-C[[:space:]]+"?([^"[:space:]]+)"?.*/\1/p')
[ -n "$c" ] && dir=$c
case "$dir" in /*) ;; *) dir="${cwd:-$PWD}/$dir" ;; esac
root=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || exit 0
[ -f "$root/.claude/nomistakes.md" ] || exit 0
last="$(git -C "$root" rev-parse --path-format=absolute --git-path nomistakes)/last-run.json"

# What the commit will contain: the index, plus tracked changes with -a/--all.
{
  git -C "$root" -c core.quotePath=false diff --cached --raw --no-abbrev -M -- . ':(exclude,glob).claude/**' |
    awk -F'\t' '{ split($1, m, " "); print $NF "\t" m[4] }'
  if printf '%s' "$cmd" | grep -Eq 'commit[^;&|]*[[:space:]](--all|-[A-Za-z]*a[A-Za-z]*)([[:space:]]|$)'; then
    git -C "$root" -c core.quotePath=false diff --name-only --diff-filter=AMR HEAD -- . ':(exclude,glob).claude/**' |
      while IFS= read -r p; do printf '%s\t%s\n' "$p" "$(git -C "$root" hash-object -- "$p" 2>/dev/null)"; done
  fi
} > "${TMPDIR:-/tmp}/nomistakes-commit.$$"

unreviewed=$(perl -MJSON::PP -e '
  my %rev; if (open my $fh, "<", $ARGV[0]) { local $/; my $j = eval { decode_json(<$fh>) } || {}; %rev = %{ $j->{reviewed} || {} } }
  my %seen; my @out;
  open my $in, "<", $ARGV[1] or exit 0;
  while (<$in>) { chomp; my ($p, $b) = split /\t/; next if !defined $p || $seen{$p}++; push @out, $p if !defined $rev{$p} || $rev{$p} ne ($b // "") }
  print join("\n", @out);
' "$last" "${TMPDIR:-/tmp}/nomistakes-commit.$$")
rm -f "${TMPDIR:-/tmp}/nomistakes-commit.$$"
[ -n "$unreviewed" ] || exit 0

count=$(printf '%s\n' "$unreviewed" | wc -l | tr -d ' ')
list=$(printf '%s\n' "$unreviewed" | head -5 | paste -sd ',' - | sed 's/,/, /g')
[ "$count" -gt 5 ] && list="$list and $((count - 5)) more"
perl -MJSON::PP -e '
  my ($count, $list) = @ARGV;
  my $msg = "nomistakes: $count file(s) in this commit were not reviewed in their current version ($list). Run /nomistakes first if you want them checked.";
  print JSON::PP->new->encode({ systemMessage => $msg, hookSpecificOutput => { hookEventName => "PreToolUse",
    additionalContext => "$msg Mention this to the user; do not block or retry the commit because of it." } });
' "$count" "$list"
exit 0
