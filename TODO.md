# TODO

## State (2026-12-02)

- v0.1.0, written against Claude Code 2.1.334's hooks-module API, tested on 2.1.335: hooks module (`hooks/register.ts`), pure decision logic (`hooks/logic.ts`).
- Tests: `node --test test/logic.spec.ts` (37 pass), `claude plugin test .` (18 pass), `claude plugin validate .` passes (warnings: no icon).
- End-to-end proof in real interactive sessions (`scripts/e2e.sh`, plus the same by hand): background shell and background subagent both compacted after the turn ended (about 37k to 6k tokens), and each task's completion notification arrived after the compact boundary. A draft in the prompt box deferred the compaction until it was cleared; the default 100k minimum skipped a 37k context. `scripts/e2e.sh` passed on commit 8de2974 (boundary 01:20:12Z, 36,831 to 5,837 tokens; notification 01:20:46Z).
- CI (`.github/workflows/test.yml`, GitHub-hosted, pins `@anthropic-ai/claude-code@2.1.335`) green on 8de2974.
- Published public 2026-12-02 (created private, full-history gitleaks clean, then made public).

## Known limits (see README "Limits")

- Hooks modules are early access. A Claude Code update can rename `classic.Stop`'s `background_tasks`, `turn.complete`, `$.session.compact` or `$.prompt.read`. CI pins `@anthropic-ai/claude-code@2.1.335`; bump it deliberately and rerun `scripts/e2e.sh`.
- The transcript records the plugin's compaction as `compactMetadata.trigger: "manual"`.
- The plugin cannot tell that someone is reading the screen; it only sees unsent text in the prompt box and open dialogs.
- Scheduled wakeups (`session_crons`: ScheduleWakeup, `/loop`) are not counted as background work.
- A `/compact` or autocompact started mid-turn lists tasks from the last turn end plus running subagents; a background shell started earlier in that same turn is missing.
- State is in memory: `/reload-plugins` or a `/config` change forgets the current wait.
- Agent-team teammates count as background work.
- Windows untested.

## Follow-ups

- Option to count scheduled wakeups (`session_crons`) as a wait, off by default. Tidy does count them.
- Option to ignore task types (for example `monitor`), if long-lived monitors turn out to trigger unwanted compactions. With the wait rule they start one wait only, so not needed yet.
- Keep the wait across a plugin reload with `$.state` (needs a `types/index.d.ts` contract).
- A plugin icon (`.claude-plugin/icon.png`, 512 px square) if it is ever submitted to the plugin directory.
- Run `scripts/e2e.sh` on macOS.
