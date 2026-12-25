#!/usr/bin/env bash
# End-to-end check of compact-on-wait in a real Claude Code session.
#
# Starts a scratch interactive session (its own tmux server, a clean
# environment, a new temp folder) with the plugin loaded from this checkout,
# asks it to start a background shell (`sleep $E2E_SLEEP`) and end its turn,
# then checks the session's transcript for:
#   1. a compact_boundary entry written while the shell was still running, and
#   2. the shell's <task-notification> arriving after that boundary.
#
# It uses your normal Claude Code login (never an API key) and costs one short
# Sonnet session. Your own user settings, plugins and MCP servers are not
# loaded (--setting-sources project,local --strict-mcp-config).
#
# Usage: scripts/e2e.sh            (needs claude, git, tmux, python3)
#        E2E_SLEEP=90 scripts/e2e.sh
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SLEEP=${E2E_SLEEP:-60}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/compact-on-wait-e2e.XXXXXX")
SID=$(python3 -c 'import uuid; print(uuid.uuid4())')
SOCK="compact-on-wait-e2e-$$"
CONFIG_DIR=${CLAUDE_CONFIG_DIR:-$HOME/.claude}
LOG="$WORK/state/claude-compact-on-wait/$SID.jsonl"
mkdir -p "$WORK/cwd" "$WORK/state"
# Its own repository, so the trust question is about this folder and not a repository above it.
git init -q "$WORK/cwd"

cleanup() { tmux -L "$SOCK" kill-server 2>/dev/null || true; }
trap cleanup EXIT

pane() { tmux -L "$SOCK" capture-pane -t e2e -p 2>/dev/null || true; }
fail() {
  echo "FAIL: $*" >&2
  echo "--- screen ---" >&2
  pane | grep -v '^\s*$' | tail -20 >&2
  echo "--- plugin log ($LOG) ---" >&2
  cat "$LOG" >&2 2>/dev/null || true
  exit 1
}
wait_for() { # seconds, description, test command...
  local limit=$1 what=$2
  shift 2
  for _ in $(seq "$limit"); do
    if "$@"; then return 0; fi
    sleep 1
  done
  fail "timed out after ${limit}s waiting for: $what"
}

# A clean environment: nothing inherited from a Claude Code session this script may run under.
cat >"$WORK/run.sh" <<EOF
#!/usr/bin/env bash
cd "$WORK/cwd"
exec env -i HOME="$HOME" PATH="$PATH" TERM=xterm-256color USER="${USER:-}" LANG=C.UTF-8 \\
  ${CLAUDE_CONFIG_DIR:+CLAUDE_CONFIG_DIR="$CLAUDE_CONFIG_DIR"} \\
  XDG_STATE_HOME="$WORK/state" DISABLE_AUTOUPDATER=1 \\
  COMPACT_ON_WAIT_MIN_TOKENS=1000 COMPACT_ON_WAIT_DELAY_SECONDS=3 \\
  claude --plugin-dir "$ROOT" --setting-sources project,local --strict-mcp-config \\
    --model sonnet --session-id "$SID" --dangerously-skip-permissions \\
    --settings '{"skipDangerousModePermissionPrompt":true}'
EOF
chmod +x "$WORK/run.sh"

echo "scratch folder: $WORK"
tmux -L "$SOCK" new-session -d -s e2e -x 200 -y 50 "$WORK/run.sh"

# The new folder asks for trust once.
for _ in $(seq 30); do
  screen=$(pane)
  if grep -qiE 'trust this (folder|repository)' <<<"$screen"; then
    tmux -L "$SOCK" send-keys -t e2e Down
    sleep 0.5
    tmux -L "$SOCK" send-keys -t e2e Enter
  fi
  if grep -q 'bypass permissions on' <<<"$screen"; then break; fi
  sleep 1
done
grep -q 'bypass permissions on' <<<"$(pane)" || fail "the session did not reach its prompt"

PROMPT="Run this exact Bash command in the background (run_in_background: true): sleep $SLEEP && echo E2E-DONE . Do not wait for it or check on it. As soon as it has started, end your turn with the single word: started"
tmux -L "$SOCK" send-keys -t e2e -l "$PROMPT"
sleep 1
tmux -L "$SOCK" send-keys -t e2e Enter

cat >"$WORK/check.py" <<'PY'
# Passes once the transcript has a compact_boundary followed by a task-notification row.
import json, sys
boundary = notification = None
for n, line in enumerate(open(sys.argv[1], encoding="utf-8"), 1):
    row = json.loads(line)
    if row.get("subtype") == "compact_boundary" and boundary is None:
        boundary = (n, row)
    message = row.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if (boundary is not None and row.get("type") == "user" and isinstance(content, str)
            and content.lstrip().startswith("<task-notification>")):
        notification = (n, row)
        break
if boundary is None or notification is None:
    sys.exit(1)
if len(sys.argv) > 2:
    meta = boundary[1].get("compactMetadata", {})
    print(f"transcript: {sys.argv[1]}")
    print(f"line {boundary[0]}: compact_boundary at {boundary[1]['timestamp']} "
          f"(preTokens {meta.get('preTokens')}, postTokens {meta.get('postTokens')})")
    print(f"line {notification[0]}: task-notification at {notification[1]['timestamp']}")
PY

wait_for 120 "the plugin's compaction" grep -qs '"event":"compacted"' "$LOG"
TRANSCRIPT=$(ls "$CONFIG_DIR"/projects/*/"$SID".jsonl 2>/dev/null | head -1)
[ -n "$TRANSCRIPT" ] || fail "no transcript for session $SID under $CONFIG_DIR/projects"
wait_for $((SLEEP + 120)) "the background shell's notification after the compaction" python3 "$WORK/check.py" "$TRANSCRIPT"
python3 "$WORK/check.py" "$TRANSCRIPT" --print
echo "plugin log: $LOG"
cat "$LOG"
echo "PASS"
