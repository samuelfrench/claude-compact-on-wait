// Engine-level tests: the plugin loaded by Claude Code's own host, with the
// engine beneath it mocked. Run with: claude plugin test .
import type { On } from "claude-code";
import { expect, mock, test, type TestBody } from "claude-code/testing";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const HOME = "/home/u";
const ID = "0b0e2f4c-1d2e-4f3a-9b8c-7d6e5f4a3b2c";
const DIR = `${HOME}/.local/state/claude-compact-on-wait`;
const LOG = `${DIR}/${ID}.jsonl`;
const START = { cwd: "/work/project", surface: "terminal", isInteractive: true } as const;
const SHELL = { id: "b7x", type: "shell", status: "running", description: "npm test", command: "npm test" };
const AGENT = { id: "a42", type: "subagent", status: "running", description: "Audit the parser", agent_type: "general-purpose" };

const TRANSCRIPT = [
  { role: "user", text: "start the tests in the background", toolUses: [] },
  { role: "assistant", text: "started", toolUses: [] },
];

type Setup = {
  tokens?: number;
  env?: Record<string, string>;
  files?: Record<string, string>;
};

function world(on: On, setup: Setup = {}) {
  const clock = mock.clock(on, { now: NOW });
  mock.env(on, { HOME, ...setup.env });
  const files = new Map(Object.entries(setup.files ?? {}));
  const state = {
    tokens: (setup.tokens ?? 150_000) as number | undefined,
    draft: "",
    status: "busy" as "busy" | "waiting" | "idle",
    agents: [] as Record<string, unknown>[],
    refuseCompact: false,
  };
  const seen = {
    compactions: [] as { trigger: string; instructions?: string }[],
    logs: [] as string[],
    toasts: [] as string[],
  };
  on("session.start", async ($, e) => ({ cwd: e.cwd }));
  on("session.id", async () => ({ value: ID }));
  on("session.usage", async () => ({ value: { startedAt: NOW, rateLimits: [], context: { tokens: state.tokens, window: 1_000_000 } } }) as never);
  on("session.info", async () => ({ value: { state: { status: state.status } } }) as never);
  on("prompt.read", async () => ({ value: { text: state.draft, cursor: state.draft.length } }));
  on("agent.list", async () => ({ value: state.agents }) as never);
  on("fs.read", async ($, e) => (files.has(e.path) ? { value: files.get(e.path)! } : { deny: `ENOENT: ${e.path}` }) as never);
  on("fs.write", async ($, e) => {
    files.set(e.path, String(e.text));
    return { value: undefined };
  });
  on("fs.exists", async ($, e) => ({ value: files.has(e.path) }));
  on("fs.rename", async ($, e) => {
    files.set(e.to, files.get(e.from) ?? "");
    files.delete(e.from);
    return { value: undefined };
  });
  on("ui.log", async ($, e) => {
    seen.logs.push(e.text);
    return { value: undefined };
  });
  on("ui.toast", async ($, e) => {
    seen.toasts.push(String(e.text));
    return { value: undefined };
  });
  on("session.compact", async ($, e) => {
    if (state.refuseCompact) throw new Error("a turn is running");
    seen.compactions.push({ trigger: e.trigger, instructions: e.instructions });
    return { messages: [{ role: "user", text: "summary", toolUses: [] }], tokensBefore: state.tokens, tokensAfter: 9000 } as never;
  });
  on("classic.Stop", async () => ({}) as never);
  on("prompt.submit", async ($, e) => ({ text: e.text }) as never);
  on("turn.start", async ($, e) => ({ turnId: e.turnId }) as never);
  on("turn.complete", async () => ({ text: "" }));
  const events = () =>
    (files.get(LOG) ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { clock, files, state, seen, events };
}

type T = Parameters<TestBody>[0];

/** One main turn that ends with `tasks` in flight. */
async function turn($: T, tasks: readonly object[], reason: "answer" | "aborted" = "answer") {
  await $.turn.start({ turnId: "t", text: "" } as never);
  await endTurn($, tasks, reason);
}

async function endTurn($: T, tasks: readonly object[], reason: "answer" | "aborted" = "answer") {
  await $.classic.Stop({ stop_hook_active: false, background_tasks: tasks, session_crons: [] } as never);
  await $.turn.complete({ reason, answer: "", durationMs: 1, turnId: "t", isAborted: reason === "aborted" } as never);
}

test("compacts a few seconds after a turn that leaves background work running", async ($, on) => {
  const { clock, seen, events, files } = world(on);
  await $.session.start(START);
  await turn($, [SHELL, AGENT]);
  await clock.advance(4_000);
  expect(seen.compactions).toEqual([]);
  await clock.advance(1_500);
  expect(seen.compactions).toHaveLength(1);
  const [only] = seen.compactions;
  expect(only?.instructions).toContain("[compact-on-wait]");
  expect(only?.instructions).toContain("- shell b7x: npm test");
  expect(only?.instructions).toContain("- subagent a42: Audit the parser (agent type general-purpose)");
  expect(only?.instructions).toContain(`${DIR}/${ID}.handoff.md`);
  expect(files.get(`${DIR}/${ID}.handoff.md`)).toContain("- shell b7x: npm test");
  expect(seen.logs).toEqual(["compacting while 2 background tasks are running (150k tokens)"]);
  expect(events().map((e) => [e.event, e.action ?? ""])).toEqual([
    ["decision", "compact"],
    ["compacted", ""],
  ]);
});

test("does nothing below the minimum context size, and says why in the log", async ($, on) => {
  const { clock, seen, events } = world(on, { tokens: 60_000 });
  await $.session.start(START);
  await turn($, [SHELL]);
  await clock.advance(30_000);
  expect(seen.compactions).toEqual([]);
  expect(events()).toEqual([expect.objectContaining({ action: "skip", reason: "context 60k is below the 100k minimum" })]);
});

test("a turn with no background work is no wait", async ($, on) => {
  const { clock, seen, files } = world(on);
  await $.session.start(START);
  await turn($, []);
  await clock.advance(60_000);
  expect(seen.compactions).toEqual([]);
  expect(files.has(LOG)).toBe(false);
});

test("a prompt the person sends during the delay wins", async ($, on) => {
  const { clock, seen } = world(on);
  await $.session.start(START);
  await turn($, [SHELL]);
  await clock.advance(2_000);
  await $.prompt.submit({ text: "one more thing", origin: { kind: "composer" } } as never);
  await $.turn.start({ turnId: "t2", text: "one more thing" } as never);
  await clock.advance(60_000);
  expect(seen.compactions).toEqual([]);
});

test("a draft in the prompt box holds the compaction until it is cleared", async ($, on) => {
  const { clock, seen, state, events } = world(on);
  await $.session.start(START);
  state.draft = "half a thought";
  await turn($, [SHELL]);
  await clock.advance(5_000);
  expect(seen.compactions).toEqual([]);
  expect(events().at(-1)).toEqual(expect.objectContaining({ action: "defer", reason: "the prompt box holds unsent text" }));
  state.draft = "";
  await clock.advance(15_000);
  expect(seen.compactions).toHaveLength(1);
});

test("a dialog waiting on the person holds the compaction", async ($, on) => {
  const { clock, seen, state } = world(on);
  await $.session.start(START);
  state.status = "waiting";
  await turn($, [SHELL]);
  await clock.advance(20_000);
  expect(seen.compactions).toEqual([]);
  state.status = "busy";
  await clock.advance(15_000);
  expect(seen.compactions).toHaveLength(1);
});

test("compacts again in the same wait once the context has grown and the cooldown has passed", async ($, on) => {
  const { clock, seen, state, events } = world(on);
  await $.session.start(START);
  await turn($, [SHELL, AGENT]);
  await clock.advance(6_000);
  expect(seen.compactions).toHaveLength(1);
  // The engine has no context size until the first response after a compaction.
  state.tokens = undefined;
  await $.turn.start({ turnId: "t2", text: "" } as never);
  await clock.advance(2_000);
  state.tokens = 105_000;
  await clock.advance(2_000);
  state.tokens = 130_000;
  await endTurn($, [SHELL]);
  await clock.advance(60 * 60_000);
  expect(seen.compactions).toHaveLength(1);
  expect(events().at(-1)?.reason).toBe("context grew 25k since the last compaction, under 50k");
  state.tokens = 160_000;
  await turn($, [SHELL]);
  await clock.advance(6_000);
  expect(seen.compactions).toHaveLength(2);
});

test("a subagent still running after the person's prompt is waited on again, a minute after the answer", async ($, on) => {
  const { clock, seen, state } = world(on, { tokens: 50_000 });
  await $.session.start(START);
  await turn($, [AGENT]); // too small to compact
  await clock.advance(6_000);
  await $.prompt.submit({ text: "how is it going?", origin: { kind: "composer" } } as never);
  state.tokens = 150_000;
  await turn($, [AGENT]);
  await clock.advance(55_000);
  expect(seen.compactions).toEqual([]);
  await clock.advance(6_000);
  expect(seen.compactions).toHaveLength(1);
});

test("long-lived work the person keeps chatting over is not a new wait each turn", async ($, on) => {
  const { clock, seen } = world(on, { tokens: 50_000 });
  await $.session.start(START);
  await turn($, [SHELL]); // a dev server starts: a wait, but too small to compact
  await clock.advance(6_000);
  await $.prompt.submit({ text: "next question", origin: { kind: "composer" } } as never);
  await turn($, [SHELL]);
  await clock.advance(6_000);
  expect(seen.compactions).toEqual([]);
});

test("an interrupted turn ends the wait", async ($, on) => {
  const { clock, seen } = world(on);
  await $.session.start(START);
  await turn($, [SHELL], "aborted");
  await clock.advance(60_000);
  expect(seen.compactions).toEqual([]);
});

test("a subagent's own turn end is not the session's", async ($, on) => {
  const { clock, seen } = world(on);
  await $.session.start(START);
  await $.turn.start({ turnId: "s", text: "", agentId: "a42" } as never);
  await $.classic.Stop({ stop_hook_active: false, agent_id: "a42", background_tasks: [SHELL] } as never);
  await $.turn.complete({ reason: "answer", answer: "", durationMs: 1, turnId: "s", isAborted: false, agentId: "a42" } as never);
  await clock.advance(60_000);
  expect(seen.compactions).toEqual([]);
});

test("COMPACT_ON_WAIT=off turns everything off, the focus text included", async ($, on) => {
  const { clock, seen } = world(on, { env: { COMPACT_ON_WAIT: "off" } });
  await $.session.start(START);
  await turn($, [SHELL]);
  await clock.advance(60_000);
  expect(seen.compactions).toEqual([]);
  await $.session.compact({ instructions: "keep the plan", trigger: "manual", messages: TRANSCRIPT } as never);
  expect(seen.compactions).toEqual([{ trigger: "manual", instructions: "keep the plan" }]);
});

test("the enabled option set to off does nothing", { options: { enabled: false } }, async ($, on) => {
  const { clock, seen } = world(on);
  await $.session.start(START);
  await turn($, [SHELL]);
  await clock.advance(60_000);
  expect(seen.compactions).toEqual([]);
});

test("a headless run (claude -p) is left alone, the focus text included", async ($, on) => {
  const { clock, seen } = world(on);
  await $.session.start({ ...START, isInteractive: false });
  await turn($, [SHELL]);
  await clock.advance(60_000);
  expect(seen.compactions).toEqual([]);
  await $.session.compact({ trigger: "auto", messages: TRANSCRIPT } as never);
  expect(seen.compactions[0]?.instructions).toBeUndefined();
});

test("a STOP file in the state folder stops it", async ($, on) => {
  const { clock, seen, events } = world(on, { files: { [`${DIR}/STOP`]: "" } });
  await $.session.start(START);
  await turn($, [SHELL]);
  await clock.advance(10_000);
  expect(seen.compactions).toEqual([]);
  expect(events().at(-1)).toEqual(expect.objectContaining({ action: "skip", reason: "STOP file present" }));
});

test("environment overrides apply: a small minimum and no delay", async ($, on) => {
  const { clock, seen } = world(on, {
    tokens: 2_000,
    env: { COMPACT_ON_WAIT_MIN_TOKENS: "1000", COMPACT_ON_WAIT_DELAY_SECONDS: "0" },
  });
  await $.session.start(START);
  await turn($, [SHELL]);
  await clock.settle();
  expect(seen.compactions).toHaveLength(1);
});

test("a /compact during a wait gets the running tasks as focus, and starts the cooldown", async ($, on) => {
  const { clock, seen } = world(on);
  await $.session.start(START);
  await turn($, [SHELL]);
  await clock.advance(1_000);
  // As /compact raises it: the engine stamps the trigger and the transcript.
  await $.session.compact({ instructions: "keep the plan", trigger: "manual", messages: TRANSCRIPT } as never);
  expect(seen.compactions).toHaveLength(1);
  expect(seen.compactions[0]?.instructions).toMatch(/^keep the plan\n\n\[compact-on-wait\][^]*- shell b7x: npm test/);
  await clock.advance(60_000);
  expect(seen.compactions).toHaveLength(1);
});

test("a setting that does not parse is named in a toast", { options: { minTokens: -1 } }, async ($, on) => {
  const { seen } = world(on);
  await $.session.start(START);
  expect(seen.toasts).toEqual(["compact-on-wait: minTokens -1 must be a number of at least 0; using 100000"]);
});

test("a compaction the engine refuses is retried at most three times in a wait", async ($, on) => {
  const { clock, seen, state, events } = world(on);
  await $.session.start(START);
  state.refuseCompact = true;
  await turn($, [SHELL]);
  await clock.advance(10 * 60_000);
  expect(seen.compactions).toEqual([]);
  expect(events().filter((e) => e.event === "compact-rejected")).toHaveLength(3);
});

test("a finished subagent is left out of the focus list", async ($, on) => {
  const { clock, seen, state } = world(on);
  await $.session.start(START);
  await turn($, [SHELL, AGENT]);
  state.agents = [{ id: "a42", taskStatus: "completed", status: "idle", description: "Audit the parser", type: "general-purpose", kind: "local_agent" }];
  await clock.advance(6_000);
  expect(seen.compactions).toHaveLength(1);
  expect(seen.compactions[0]?.instructions).toContain("- shell b7x");
  expect(seen.compactions[0]?.instructions).not.toContain("a42");
});
