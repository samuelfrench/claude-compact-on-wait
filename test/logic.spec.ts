// Unit tests for the pure decision logic. Run with: node --test test/logic.spec.ts
// (Node 22.18+ or 23.6+ strips the TypeScript types by itself.)
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULTS,
  FOCUS_MARKER,
  MINUTE,
  SECOND,
  decide,
  delayOf,
  focusText,
  handoffText,
  isPersonsOrigin,
  mergeInstructions,
  nextWait,
  readConfig,
  stateDirOf,
  taskLine,
  tasksOf,
  type Snapshot,
  type Task,
} from "../hooks/logic.ts";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const shell = (id: string): Task => ({ id, type: "shell" });
const agent = (id: string): Task => ({ id, type: "subagent" });

function snapshot(over: Partial<Snapshot> = {}): Snapshot {
  return {
    config: DEFAULTS,
    isStopped: false,
    wait: { ids: ["a1"], startedAt: NOW - 5 * SECOND },
    isTurnRunning: false,
    isCompacting: false,
    sessionStatus: "busy",
    draft: "",
    contextTokens: 150_000,
    now: NOW,
    lastCompactAt: undefined,
    firstCheckAt: NOW,
    ...over,
  };
}

describe("readConfig", () => {
  test("defaults with no options and no environment", () => {
    const { config, problems } = readConfig({}, {});
    assert.deepEqual(config, DEFAULTS);
    assert.deepEqual(problems, []);
  });

  test("options set the values", () => {
    const { config } = readConfig(
      { enabled: false, minTokens: 50_000, delaySeconds: 2, cooldownMinutes: 1, focusInstructions: false, handoffFile: false },
      {},
    );
    assert.equal(config.enabled, false);
    assert.equal(config.minTokens, 50_000);
    assert.equal(config.delayMs, 2 * SECOND);
    assert.equal(config.cooldownMs, 1 * MINUTE);
    assert.equal(config.focus, false);
    assert.equal(config.handoff, false);
  });

  test("the environment overrides the options", () => {
    const { config, problems } = readConfig(
      { enabled: true, minTokens: 50_000 },
      {
        COMPACT_ON_WAIT: "off",
        COMPACT_ON_WAIT_MIN_TOKENS: "2000",
        COMPACT_ON_WAIT_DELAY_SECONDS: "0",
        COMPACT_ON_WAIT_COOLDOWN_MINUTES: "0.5",
      },
    );
    assert.deepEqual(problems, []);
    assert.equal(config.enabled, false);
    assert.equal(config.minTokens, 2000);
    assert.equal(config.delayMs, 0);
    assert.equal(config.cooldownMs, 30 * SECOND);
  });

  test("COMPACT_ON_WAIT=on turns it back on over a setting that is off", () => {
    assert.equal(readConfig({ enabled: false }, { COMPACT_ON_WAIT: "on" }).config.enabled, true);
    assert.equal(readConfig({ enabled: false }, { COMPACT_ON_WAIT: "1" }).config.enabled, true);
  });

  test("bad values keep their defaults and are reported", () => {
    const { config, problems } = readConfig(
      { minTokens: -5, delaySeconds: "soon" },
      { COMPACT_ON_WAIT: "maybe" },
    );
    assert.equal(config.minTokens, DEFAULTS.minTokens);
    assert.equal(config.delayMs, DEFAULTS.delayMs);
    assert.equal(config.enabled, true);
    assert.equal(problems.length, 3);
    assert.match(problems.join("\n"), /minTokens -5/);
    assert.match(problems.join("\n"), /COMPACT_ON_WAIT "maybe"/);
  });

  test("empty strings count as unset", () => {
    const { config, problems } = readConfig({ minTokens: "" }, { COMPACT_ON_WAIT_MIN_TOKENS: "" });
    assert.equal(config.minTokens, DEFAULTS.minTokens);
    assert.deepEqual(problems, []);
  });
});

describe("tasksOf", () => {
  test("drops duplicate and id-less entries, keeps order", () => {
    const tasks = tasksOf([
      { id: "b1", type: "shell" },
      { id: "a1", type: "subagent" },
      { id: "b1", type: "shell" },
      { id: "", type: "shell" },
    ]);
    assert.deepEqual(
      tasks.map((t) => t.id),
      ["b1", "a1"],
    );
  });

  test("no list is no tasks", () => {
    assert.deepEqual(tasksOf(undefined), []);
  });
});

describe("nextWait", () => {
  test("new work at a turn end starts a wait", () => {
    assert.deepEqual(nextWait(undefined, [], [agent("a1")], NOW), { ids: ["a1"], startedAt: NOW });
  });

  test("nothing in flight is no wait", () => {
    assert.equal(nextWait({ ids: ["a1"], startedAt: 0 }, ["a1"], [], NOW), undefined);
  });

  test("a shell that was already in flight at the last turn end starts no wait", () => {
    // A dev server started long ago, and the person chatting since: not a wait.
    assert.equal(nextWait(undefined, ["dev"], [shell("dev")], NOW), undefined);
  });

  test("a subagent or workflow still running after the person's prompt is a resumed wait, with a longer delay", () => {
    for (const type of ["subagent", "workflow"]) {
      const wait = nextWait(undefined, ["a1", "dev"], [{ id: "a1", type }, shell("dev")], NOW);
      assert.deepEqual(wait, { ids: ["a1", "dev"], startedAt: NOW, isResumed: true });
      assert.equal(delayOf(wait!, DEFAULTS), MINUTE);
      assert.equal(delayOf(wait!, { ...DEFAULTS, delayMs: 5 * MINUTE }), 5 * MINUTE);
    }
    assert.equal(delayOf({ ids: ["a1"], startedAt: NOW }, DEFAULTS), 5 * SECOND);
  });

  test("a wait goes on while any of its work runs", () => {
    const wait = { ids: ["a1", "a2"], startedAt: NOW - MINUTE, isResumed: true };
    assert.deepEqual(nextWait(wait, ["a1", "a2"], [agent("a2"), agent("a3")], NOW), {
      ids: ["a2", "a3"],
      startedAt: NOW - MINUTE,
    });
  });

  test("once all of a wait's work is gone, new work starts a new wait", () => {
    const wait = { ids: ["a1"], startedAt: NOW - MINUTE };
    assert.deepEqual(nextWait(wait, ["a1"], [shell("b1")], NOW), { ids: ["b1"], startedAt: NOW });
  });
});

describe("decide", () => {
  test("compacts when the session only waits on background work", () => {
    assert.deepEqual(decide(snapshot()), { action: "compact" });
  });

  test("skips when disabled", () => {
    assert.deepEqual(decide(snapshot({ config: { ...DEFAULTS, enabled: false } })), {
      action: "skip",
      reason: "disabled",
    });
  });

  test("skips when a STOP file is present", () => {
    assert.equal(decide(snapshot({ isStopped: true })).action, "skip");
  });

  test("skips with no wait", () => {
    assert.deepEqual(decide(snapshot({ wait: undefined })), { action: "skip", reason: "no wait on background work" });
  });

  test("compacts again only once the context has grown by half the minimum since the last compaction", () => {
    const later = { lastCompactAt: NOW - 20 * MINUTE, contextTokens: 150_000 };
    assert.deepEqual(decide(snapshot({ ...later, baseTokens: 110_000 })), {
      action: "skip",
      reason: "context grew 40k since the last compaction, under 50k",
    });
    assert.equal(decide(snapshot({ ...later, baseTokens: 100_000 })).action, "compact");
    // Size after the last compaction unknown: no growth to show for it.
    assert.equal(decide(snapshot(later)).action, "skip");
  });

  test("never compacts while a turn runs", () => {
    assert.deepEqual(decide(snapshot({ isTurnRunning: true })), { action: "skip", reason: "a turn is running" });
  });

  test("skips while a compaction is running", () => {
    assert.equal(decide(snapshot({ isCompacting: true })).action, "skip");
  });

  test("skips a context below the minimum", () => {
    assert.deepEqual(decide(snapshot({ contextTokens: 40_000 })), {
      action: "skip",
      reason: "context 40k is below the 100k minimum",
    });
  });

  test("skips an unknown context size", () => {
    assert.equal(decide(snapshot({ contextTokens: undefined })).action, "skip");
  });

  test("the minimum is inclusive", () => {
    assert.equal(decide(snapshot({ contextTokens: 100_000 })).action, "compact");
  });

  test("defers while a dialog waits on the person", () => {
    const d = decide(snapshot({ sessionStatus: "waiting", waitingFor: "permission prompt" }));
    assert.deepEqual(d, {
      action: "defer",
      reason: "waiting on the person (permission prompt)",
      retryInMs: DEFAULTS.recheckMs,
    });
  });

  test("defers while the prompt box holds unsent text", () => {
    const d = decide(snapshot({ draft: "let me ask" }));
    assert.equal(d.action, "defer");
  });

  test("whitespace in the prompt box is not a draft", () => {
    assert.equal(decide(snapshot({ draft: "  \n" })).action, "compact");
  });

  test("defers until the cooldown since the last compaction has passed", () => {
    const d = decide(snapshot({ lastCompactAt: NOW - 4 * MINUTE, baseTokens: 40_000 }));
    assert.deepEqual(d, { action: "defer", reason: "cooldown, 360 s left", retryInMs: 6 * MINUTE });
    assert.equal(decide(snapshot({ lastCompactAt: NOW - 10 * MINUTE, baseTokens: 40_000 })).action, "compact");
  });

  test("gives up on a wait held off for too long", () => {
    const d = decide(snapshot({ draft: "still typing", firstCheckAt: NOW - 30 * MINUTE }));
    assert.equal(d.action, "skip");
    assert.match((d as { reason: string }).reason, /gave up after 30 min/);
  });
});

describe("focus text", () => {
  const tasks = [
    { id: "a1b2", type: "subagent", description: "Audit the parser", agent_type: "general-purpose" },
    { id: "bx9", type: "shell", description: "npm test", command: "npm test" },
    { id: "wf1", type: "workflow", name: "nightly" },
  ];

  test("names every task with its id, and tells the summary not to restart them", () => {
    const text = focusText(tasks, "/state/s1.handoff.md");
    assert.ok(text.startsWith(FOCUS_MARKER));
    assert.match(text, /- subagent a1b2: Audit the parser \(agent type general-purpose\)/);
    assert.match(text, /- shell bx9: npm test\n/);
    assert.match(text, /- workflow wf1: nightly/);
    assert.match(text, /do not start them again/);
    assert.match(text, /saved at \/state\/s1\.handoff\.md/);
  });

  test("no tasks, no text", () => {
    assert.equal(focusText([]), "");
  });

  test("a command unlike the description is shown after it", () => {
    assert.equal(
      taskLine({ id: "b1", type: "shell", description: "run the suite", command: "make test" }),
      "- shell b1: run the suite (command: make test)",
    );
  });

  test("long text is cut and flattened", () => {
    const line = taskLine({ id: "x", type: "shell", description: `a\n${"b".repeat(400)}` });
    assert.ok(line.length < 200);
    assert.ok(!line.includes("\n"));
  });

  test("merging adds the focus once, after the caller's instructions", () => {
    const focus = focusText(tasks);
    assert.equal(mergeInstructions(undefined, focus), focus);
    assert.equal(mergeInstructions("keep the plan", focus), `keep the plan\n\n${focus}`);
    assert.equal(mergeInstructions(focus, focus), focus);
    assert.equal(mergeInstructions("keep the plan", ""), "keep the plan");
  });

  test("the handoff file lists the tasks", () => {
    const text = handoffText(tasks, "s1", NOW, 140_000);
    assert.match(text, /^# compact-on-wait handoff/);
    assert.match(text, /at 140k tokens/);
    assert.match(text, /- shell bx9: npm test/);
  });
});

describe("isPersonsOrigin", () => {
  test("the person's own prompts", () => {
    for (const kind of ["composer", "bridge", "sdk", "slack-ping"]) assert.equal(isPersonsOrigin({ kind }), true, kind);
    assert.equal(isPersonsOrigin({ kind: "plugin", asUser: true }), true);
  });

  test("everything else", () => {
    for (const kind of ["task-notification", "scheduled-trigger", "peer", "peer-send-message", "coordinator", "plugin", "unclassified"])
      assert.equal(isPersonsOrigin({ kind }), false, kind);
    assert.equal(isPersonsOrigin(undefined), false);
  });
});

describe("stateDirOf", () => {
  test("XDG_STATE_HOME first, then HOME, then USERPROFILE", () => {
    assert.equal(stateDirOf({ XDG_STATE_HOME: "/x/state/", HOME: "/home/u" }), "/x/state/claude-compact-on-wait");
    assert.equal(stateDirOf({ HOME: "/home/u" }), "/home/u/.local/state/claude-compact-on-wait");
    assert.equal(stateDirOf({ USERPROFILE: "C:\\Users\\u" }), "C:\\Users\\u/.local/state/claude-compact-on-wait");
    assert.equal(stateDirOf({}), undefined);
  });
});
