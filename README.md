# compact-on-wait

A Claude Code plugin that compacts the conversation automatically while the session is only waiting on background work.

You start a long job in the background (a subagent, a workflow, `npm test` with `run_in_background`), Claude ends its turn, and the session sits there until the job reports back. That idle stretch is a good moment to compact: no turn is running, and the job's report then lands in a small context instead of a 300k-token one. Like any compaction it drops details; see [Measured](#measured) for how many. This plugin runs `/compact` for you at that moment, and tells the summary which tasks are still running so Claude waits for them instead of starting them again.

## Install

At the prompt of a Claude Code session in a terminal:

```
/plugin marketplace add samuelfrench/claude-compact-on-wait
/plugin install compact-on-wait@compact-on-wait
```

Or in one line: `/plugin install compact-on-wait --marketplace samuelfrench/claude-compact-on-wait`. From a shell: `claude plugin marketplace add samuelfrench/claude-compact-on-wait` then `claude plugin install compact-on-wait@compact-on-wait`.

It needs a Claude Code build with hooks modules (the plugin "mod" API). It was written against Claude Code 2.1.334's API and tested on 2.1.358. That API is early access and can change between releases.

## Measured

Measured on 2026-12-25 by the author on Claude Code 2.1.358 with Opus 5.6. One person's sessions, one model, small samples.

**Live test.** Six copies of one real working session, three with the plugin and three without. Each waited on a 90-second background job and then got the same 10 questions about the earlier work. The questions were written by a separate agent from the transcript, before any run.

| | Without | With |
| --- | --- | --- |
| Context per question | 282k tokens | 67k tokens |
| Correct answers | 30 of 30 | 21 of 30 (8, 7 and 6 of 10) |
| Wrong answers | 0 | 0; the other 9 were "I don't know" |
| Median time to answer | 1.0 s | 1.2 s |
| Compaction | none | 37 to 50 s, finished 34 to 48 s before the job reported back |

**Replay.** 55 interactive sessions over 4.4 weeks, run through the plugin's rules with `minTokens` at 200,000. This is an estimate: context growth is taken from the real requests, and every compaction is assumed to land at the real median size (132k tokens at the next request).

- The main chats waited on background work for about 93 hours in total.
- Tokens read by the main chats: about 9% lower. Weighted by token price, and counting the extra compactions, about 5% lower. Subagents' own usage is not included and does not change.
- Time saved against automatic compaction: none found. Claude Code prepares most of them ahead or runs them while the chat is idle, and none of the 56 in that month held up a turn. Typing `/compact` by hand took about 14 minutes that month, over 20 times.

So it is worth having if you run long sessions with many background tasks and usage limits are what stops you. If you need the chat to keep every detail, leave it off or raise `minTokens`.

## When it compacts

Only in interactive sessions: headless runs (`claude -p`, the SDK) are left alone. All of these must hold:

1. **The main turn has ended** with a normal answer. An interrupted turn (Esc), an API error or a refusal ends the wait instead: you are at the keyboard.
2. **Background work is still running.** Claude Code's Stop event lists the work in flight. A wait starts when a turn ends with new work, or with a subagent or workflow still running from before. A shell you keep chatting over (a dev server) is one wait, not one per turn. A prompt you send ends the wait; the answer to it starts another while a subagent or workflow still runs.
3. **Nobody is about to type.** The plugin waits `delaySeconds` (5) after the turn, so a queued prompt or a quick reply goes first; after a prompt of yours, with no new work started, it waits a minute. It holds off while the prompt box has unsent text or a dialog (permission prompt, question) is open, and looks again every 15 s for up to 30 minutes.
4. **The context is big enough:** at least `minTokens` (100,000) input tokens on the last response.
5. **The last compaction is old enough and has been used up:** at least `cooldownMinutes` (10) ago, and the context has grown by at least half of `minTokens` since. A long wait can so be compacted more than once, and a session whose tools and instruction files alone exceed the minimum is not compacted over and over. A `/compact` you run yourself and an autocompact count as the last compaction too.

It never compacts mid-turn: `$.session.compact` only runs between turns, and the plugin checks that no turn has started before it calls it.

## What the summary is told

Every compaction of the main conversation while background work runs (this plugin's, your `/compact`, autocompact) gets this added to its instructions:

```
[compact-on-wait] Background work is still running. It reports back by itself after this compaction:
- subagent a7c3f1e2: Audit the parser (agent type general-purpose)
- shell b9k2x: npm test
Keep each task's id and purpose in the summary. After the compaction, wait for these tasks' completion notifications; do not start them again and do not redo their work.
The same list is saved at ~/.local/state/claude-compact-on-wait/<session id>.handoff.md.
```

Before its own compaction the plugin writes that list to the handoff file. A line in the transcript says it is compacting: `compact-on-wait: compacting while 2 background tasks are running (142k tokens)`.

## Settings

Set them in `/config` (each is a row there), or under `pluginConfigs["compact-on-wait@compact-on-wait"].options` in `~/.claude/settings.json`. An environment variable overrides its setting.

| Setting | Default | Environment variable | Meaning |
| --- | --- | --- | --- |
| `enabled` | `true` | `COMPACT_ON_WAIT` (`on`/`off`) | Off: the plugin does nothing, focus text included. |
| `minTokens` | `100000` | `COMPACT_ON_WAIT_MIN_TOKENS` | Smallest context worth compacting. |
| `delaySeconds` | `5` | `COMPACT_ON_WAIT_DELAY_SECONDS` | Wait after the turn ends before compacting. |
| `cooldownMinutes` | `10` | `COMPACT_ON_WAIT_COOLDOWN_MINUTES` | Least time between two of its compactions. |
| `focusInstructions` | `true` | | Add the running tasks to every compaction's instructions. |
| `handoffFile` | `true` | | Write the running tasks to the handoff file first. |

A value that does not parse keeps its default, and a toast at session start names it.

**Kill switches:** `COMPACT_ON_WAIT=off` in the environment, `enabled` off in `/config` (takes effect at once), or a file named `STOP` in the state folder (`touch ~/.local/state/claude-compact-on-wait/STOP`; checked before every compaction, remove it to resume).

## Log

One JSON line per decision, private to you, in `${XDG_STATE_HOME:-~/.local/state}/claude-compact-on-wait/<session id>.jsonl` (moved to `.jsonl.1` past 512 KiB). A session that never ends a turn with background work running writes nothing.

```
{"at":"2026-12-03T01:13:38.366Z","event":"decision","action":"defer","reason":"the prompt box holds unsent text","tokens":36764,"tasks":["bwcl4lh6e"]}
{"at":"2026-12-03T01:13:53.373Z","event":"decision","action":"compact","tokens":36764,"tasks":["bwcl4lh6e"],"handoff":".../c8efb061-....handoff.md"}
{"at":"2026-12-03T01:14:01.509Z","event":"compacted","tokensBefore":36767,"tokensAfter":5820}
{"at":"2026-12-03T01:14:22.674Z","event":"decision","action":"skip","reason":"context 37k is below the 100k minimum","tokens":36844,"tasks":["bahdfhxzh"]}
```

`tokensAfter` is Claude Code's own figure and counts the summary and kept messages only. The system prompt, tools and instruction files come on top at the next response. In one large real session a compaction went from 293k to 30k by that figure, and the next response read 108k. If your sessions start out large, raise `minTokens`.

## How it works

It is a hooks module (`hooks/register.ts`), the in-process plugin API Claude Code exposes as `register(on, options)`:

- `classic.Stop` (main loop only) reads `background_tasks`, Claude Code's own list of in-flight subagents, workflows, shells and monitors.
- `turn.start` / `turn.complete` track whether the main turn runs. After a turn that ended with new background work, a `$.clock.after` timer looks again `delaySeconds` later.
- At that look it reads `$.session.usage()` (context size), `$.session.info()` (a dialog waiting on you), `$.prompt.read()` (unsent text) and the STOP file, then decides (`hooks/logic.ts`, pure functions).
- It compacts with `$.session.compact({ instructions })`, the same call `/compact` makes.
- A `session.compact` hook adds the running-task list to compactions it did not start.
- `prompt.submit` from you (typed, Remote Control, SDK) ends the wait; task notifications and other agents' messages do not.

Background subagents and shells keep running through a compaction, and their completion notifications arrive afterwards as usual. Claude Code also re-attaches its own note about each still-running shell after a compaction.

## Limits

- **Early-access API.** Hooks modules are early access; a Claude Code update can rename or change the events this uses. Pin a version if you depend on it.
- **It cannot see you reading.** It treats the prompt box and open dialogs as the signal that you are there. If you are reading the last answer when the delay runs out, the compaction still happens (the answer stays on screen above the compaction line).
- **The transcript records the compaction as `manual`** (`compactMetadata.trigger`), because Claude Code files a plugin's compaction that way.
- **Scheduled wakeups do not count as background work** (ScheduleWakeup, `/loop`, session crons). Only tasks in `background_tasks` do.
- **A `/compact` or autocompact started mid-turn** gets the task list from the last turn end plus subagents running now; a background shell started earlier in the same turn is missing from that list.
- **The plugin keeps its state in memory.** `/reload-plugins` or a settings change forgets the current wait (the next turn end starts fresh).
- **Agent-team teammates** in flight count as background work.
- Tested on Linux. macOS should work; Windows is untested.

## Develop

```
node --test test/logic.spec.ts   # decision logic, plain Node 22.18+ (type stripping)
claude plugin test .              # engine-level tests against Claude Code's own host
claude plugin validate .
scripts/e2e.sh                    # real session: compacts while a background shell runs (uses your login, ~1 short Sonnet session)
claude --plugin-dir .             # try it in a session without installing
```

Type-checking: run `claude --plugin-dir .` once so Claude Code writes its types to `.claude-plugin/types/`, then `npx -p typescript tsc -p .`.

## Claude Code's own idle compaction

Claude Code also compacts by itself (`idleCompaction`, on by default): once a conversation of 200,000 tokens or more has been left alone for about an hour, just before its prompt cache expires. That is about cache cost, not about using the wait. This plugin acts seconds after the turn ends and from 100,000 tokens. The two work together.

## Credit

[Tidy](https://github.com/jmcarthur/claude-plugins/tree/main/tidy) by jmcarthur (MIT) showed the way: it reads the Stop event's `background_tasks` to tell a wait on background work from a finished session, and runs `$.session.compact` after the turn ends. Tidy gives Claude a tool to compact itself and suggests it at boundaries; it never compacts on its own. This plugin is a separate, smaller implementation that compacts automatically. No Tidy code is copied.

## License

MIT
