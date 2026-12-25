# TODO

## State (2026-12-25)

- v0.2.0: a wait can be compacted more than once (cooldown passed and the context grown by half of `minTokens` since the last compaction), and a subagent or workflow still running after a prompt of yours starts a new wait (one minute after the answer). Why: with overlapping agents, a session of several hours was one single wait and got one compaction, and any prompt switched the plugin off until new work started.
- v0.2.1: does nothing in headless runs (`claude -p`, the SDK), so a user-scope install does not touch scheduled jobs.
- Tested on Claude Code 2.1.358: `node --test test/logic.spec.ts` (38 pass), `claude plugin test .` (20 pass), `claude plugin validate .`, `tsc -p .`, and `scripts/e2e.sh` in a real session (30,329 to 6,609 tokens by Claude Code's figure, which leaves out the system prompt and tools; the shell's notification came 32 s after the compaction).
- `scripts/e2e.sh` now answers the newer "Trust this repository?" question and makes its scratch folder a repository of its own, so it never trusts a folder above it.
- CI pins `@anthropic-ai/claude-code@2.1.358`.
- Published public 2026-12-02 (full-history gitleaks clean).

- Measured 2026-12-25 (README "Measured"): 282k to 67k tokens per question, 21 of 30 recall answers against 30 of 30, no faster answers, about 5% lower price-weighted main-chat usage in a one-month replay. Idea, not built: a `focusInstructions` text that also asks the summary to keep file names, numbers and exact titles, then rerun the recall test.

## Known limits (see README "Limits")

- Hooks modules are early access. A Claude Code update can rename `classic.Stop`'s `background_tasks`, `turn.complete`, `$.session.compact` or `$.prompt.read`. CI pins `@anthropic-ai/claude-code@2.1.358`; bump it deliberately and rerun `scripts/e2e.sh`.
- The transcript records the plugin's compaction as `compactMetadata.trigger: "manual"`.
- The plugin cannot tell that someone is reading the screen; it only sees unsent text in the prompt box and open dialogs.
- Scheduled wakeups (`session_crons`: ScheduleWakeup, `/loop`) are not counted as background work.
- A `/compact` or autocompact started mid-turn lists tasks from the last turn end plus running subagents; a background shell started earlier in that same turn is missing.
- State is in memory: `/reload-plugins` or a `/config` change forgets the current wait.
- Agent-team teammates count as background work.
- Windows untested.

## Follow-ups

- Option to count scheduled wakeups (`session_crons`) as a wait, off by default. Tidy does count them.
- Option to ignore task types (for example `monitor`), if long-lived monitors turn out to trigger unwanted compactions. Only new ones start a wait, so not needed yet.
- Rejected: hooking `turn.step` to read the context size right after a compaction. It would put a hook on every model request; a one-second look at `$.session.usage()` during the first turn gives the same number.
- Keep the wait across a plugin reload with `$.state` (needs a `types/index.d.ts` contract).
- A plugin icon (`.claude-plugin/icon.png`, 512 px square) if it is ever submitted to the plugin directory.
- Run `scripts/e2e.sh` on macOS.
