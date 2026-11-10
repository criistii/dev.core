#!/bin/bash
# nomistakes: run a build or test command with a time limit and print a compact verdict.
#
#   run.sh [-C dir] SECONDS -- command arg...    runs the command exactly as given (no re-quoting)
#   run.sh [-C dir] SECONDS 'command string'     runs the string with bash -c (for && chains)
#
# Output: the first error lines, a short tail, the full log's path, and a last line
#   RESULT: ok|fail|infra|timeout (exit N, Ss)
# "infra" means the tools or environment failed (simulator, package fetch, locked build
# database, missing CLI, network, sandbox), not the code. The exit status is always 0;
# read the RESULT line. macOS has no `timeout`, so perl enforces the limit and kills
# the command's whole process group. Keep SECONDS under the Bash tool's limit (600).
set -uo pipefail

if [ "${1:-}" = "-C" ]; then cd "$2" || exit 2; shift 2; fi
limit=${1:?"usage: run.sh [-C dir] SECONDS -- command arg... | 'command string'"}
shift
[ $# -gt 0 ] || { echo "usage: run.sh [-C dir] SECONDS -- command arg... | 'command string'" >&2; exit 2; }
# Either "--" followed by argv, or one shell string.
if [ "$1" = "--" ]; then set -- "$@"; else set -- "$*"; fi

logdir="${TMPDIR:-/tmp}/nomistakes-logs"
mkdir -p "$logdir"
log=$(mktemp "$logdir/run.XXXXXX")
start=$(date +%s)

perl -MPOSIX=:sys_wait_h -e '
  my $limit = shift @ARGV;
  my @cmd = @ARGV;
  my $pid = fork() // die "fork: $!";
  if ($pid == 0) {
    setpgrp(0, 0);
    open(STDIN, "<", "/dev/null");
    if ($cmd[0] eq "--") { shift @cmd; exec { $cmd[0] } @cmd or do { print STDERR "command not found: $cmd[0]\n"; exit 127 }; }
    exec("/bin/bash", "-c", $cmd[0]) or exit 127;
  }
  local $SIG{ALRM} = sub {
    kill("TERM", -$pid);
    for (1 .. 20) { last if waitpid($pid, WNOHANG) > 0; select(undef, undef, undef, 0.25); }
    kill("KILL", -$pid);
    exit 124;
  };
  alarm $limit;
  waitpid($pid, 0);
  exit(($? & 127) ? 128 + ($? & 127) : $? >> 8);
' "$limit" "$@" >"$log" 2>&1
status=$?
secs=$(( $(date +%s) - start ))

# Real code or test failures (compiler errors with a location, failed tests).
code_re='^[^ ].*:[0-9]+(:[0-9]+)?: (fatal )?error: |error (CS|FS|BC)[0-9]+|Test Case .* failed|✘ Test|Test .* (failed|recorded an issue)|\[FAIL\]|^ *Failed [A-Za-z_]|^ *(FAIL|✕|×) |Some tests failed|^ *[0-9]+ failing|^not ok [0-9]+'
# Environment and tooling failures.
infra_re='database is locked|Unable to boot|Failed to boot|Unable to find a destination matching|Unable to find a device matching|CoreSimulatorService|Simulator device failed|Test runner never began executing|Failed to install or launch the test runner|never finished bootstrapping|Could not resolve package dependencies|Couldn.t fetch updates|failed to clone|Could not resolve host|network connection was lost|appears to be offline|Unable to load the service index|NETSDK1004|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|Address already in use|port [0-9]+ (is )?(taken|in use|not open)|command not found|Could not spawn|Operation not permitted|requires a provisioning profile'
# Anything that looks like an error, for the excerpt.
excerpt_re='error|Error|ERROR|failed|FAILED|Failed|✘|✕|\[FAIL\]|fatal|Fatal|panic:|Exception|Assertion'

if [ "$status" -eq 0 ]; then
  result=ok
elif [ "$status" -eq 124 ]; then
  result=timeout
elif [ "$status" -eq 127 ]; then
  result=infra
elif grep -Eq "$code_re" "$log"; then
  result=fail
elif grep -Eq "$infra_re" "$log"; then
  result=infra
else
  result=fail
fi

cut_lines() { cut -c1-300; }

if [ "$result" = ok ]; then
  # Test summaries, if any.
  grep -E 'Executed [0-9]+ tests?|Test run with [0-9]+ tests?|tests? passed|Passed!|^Tests: |✔ Test run|All tests passed|[0-9]+ passing' "$log" | tail -n 3 | cut_lines
else
  echo "--- first errors ---"
  if [ "$result" = fail ]; then
    { grep -E "$code_re" "$log"; grep -E "$excerpt_re" "$log"; } | awk '!seen[$0]++' | head -n 15 | cut_lines
  else
    { grep -E "$infra_re" "$log"; grep -E "$excerpt_re" "$log"; } | awk '!seen[$0]++' | head -n 10 | cut_lines
  fi
  echo "--- last lines ---"
  tail -n 12 "$log" | cut_lines
fi
echo "LOG: $log"
echo "RESULT: $result (exit $status, ${secs}s)"
exit 0
