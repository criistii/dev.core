#!/bin/bash
# Install the Claude Code setup in claude/ into ~/.claude (or $CLAUDE_CONFIG_DIR).
#
#   ./install.sh               link skills and agents (edits in this repo are live at once)
#   ./install.sh --copy        copy them instead of linking
#   ./install.sh --no-hooks    don't add the hooks from claude/settings/ to settings.json
#   ./install.sh --uninstall   remove the links and hooks this script added
#
# Nothing is deleted: anything already at a target is moved to <name>.backup-<time>.
# settings.json is merged (a backup is kept), never replaced, and hooks are never added twice.
set -euo pipefail

REPO=$(cd "$(dirname "$0")" && pwd)
SRC="$REPO/claude"
DEST="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
mode=link
hooks=1
uninstall=0
for a in "$@"; do
  case "$a" in
    --copy) mode=copy ;;
    --no-hooks) hooks=0 ;;
    --uninstall) uninstall=1 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done
command -v jq >/dev/null || { echo "install.sh needs jq (macOS 15+ ships it; otherwise: brew install jq)" >&2; exit 1; }
stamp=$(date +%Y%m%d-%H%M%S)
SETTINGS="$DEST/settings.json"
mkdir -p "$DEST/skills" "$DEST/agents"

items() {  # prints "source<TAB>target" for every skill directory and agent file
  local s
  for s in "$SRC"/skills/*/; do s=${s%/}; printf '%s\t%s\n' "$s" "$DEST/skills/$(basename "$s")"; done
  for s in "$SRC"/agents/*.md; do printf '%s\t%s\n' "$s" "$DEST/agents/$(basename "$s")"; done
}

# jq filter: drop hooks whose command runs the same script as one in the fragment.
# Commands are compared by their path after ".claude/", so ~ and absolute forms match.
JQ_KEY='def key: sub(".*\\.claude/"; "");'

if [ $uninstall = 1 ]; then
  echo "Removing links into $SRC from $DEST"
  while IFS=$'\t' read -r src dst; do
    if [ -L "$dst" ] && [ "$(readlink "$dst")" = "$src" ]; then rm "$dst"; echo "  removed  $dst"
    elif [ -e "$dst" ]; then echo "  kept     $dst (not a link to this repo; remove it by hand if it's a copy)"; fi
  done < <(items)
  if [ $hooks = 1 ] && [ -f "$SETTINGS" ]; then
    for frag in "$SRC"/settings/*-hooks.json; do
      [ -f "$frag" ] || continue
      cp "$SETTINGS" "$SETTINGS.backup-$stamp"
      jq --slurpfile f "$frag" "$JQ_KEY"'
        ([$f[0].hooks[][]?.hooks[]?.command | key]) as $mine
        | .hooks |= (if . == null then null else with_entries(.value |= (map(.hooks |= map(select((.command // "" | key) as $c | $mine | index($c) | not))) | map(select(.hooks | length > 0))))
            | with_entries(select(.value | length > 0)) end)
        | if .hooks == {} then del(.hooks) else . end' "$SETTINGS.backup-$stamp" > "$SETTINGS"
      echo "  hooks    removed the entries from $(basename "$frag") (backup: $SETTINGS.backup-$stamp)"
    done
  fi
  exit 0
fi

echo "Installing $SRC into $DEST ($mode)"
while IFS=$'\t' read -r src dst; do
  if [ $mode = link ] && [ -L "$dst" ] && [ "$(readlink "$dst")" = "$src" ]; then echo "  ok       $dst"; continue; fi
  if [ $mode = copy ] && [ -e "$dst" ] && [ ! -L "$dst" ] && diff -rq "$src" "$dst" >/dev/null 2>&1; then echo "  ok       $dst"; continue; fi
  if [ -e "$dst" ] || [ -L "$dst" ]; then mv "$dst" "$dst.backup-$stamp"; echo "  backup   $dst -> $(basename "$dst").backup-$stamp"; fi
  if [ $mode = link ]; then ln -s "$src" "$dst"; echo "  link     $dst"; else cp -R "$src" "$dst"; echo "  copy     $dst"; fi
done < <(items)

if [ $hooks = 1 ]; then
  [ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"
  for frag in "$SRC"/settings/*-hooks.json; do
    [ -f "$frag" ] || continue
    merged=$(jq --slurpfile f "$frag" "$JQ_KEY"'
      reduce ($f[0].hooks | to_entries[]) as $e (.;
        ([(.hooks[$e.key] // [])[].hooks[]?.command | key]) as $have
        | .hooks[$e.key] = ((.hooks[$e.key] // [])
            + [ $e.value[] | .hooks |= map(select((.command | key) as $c | $have | index($c) | not)) | select(.hooks | length > 0) ]))' "$SETTINGS")
    if [ "$merged" = "$(jq . "$SETTINGS")" ]; then
      echo "  ok       hooks from $(basename "$frag") already in settings.json"
    else
      cp "$SETTINGS" "$SETTINGS.backup-$stamp"
      printf '%s\n' "$merged" > "$SETTINGS"
      echo "  hooks    added $(basename "$frag") to settings.json (backup: $(basename "$SETTINGS").backup-$stamp)"
    fi
  done
fi
echo "Done. Start a new Claude Code session to load new skills, agents and hooks."
