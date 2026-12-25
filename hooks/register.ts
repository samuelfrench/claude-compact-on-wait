// compact-on-wait: compacts the main conversation once the session is only
// waiting on background work. The turn has ended, one or more background
// tasks (subagents, workflows, background shells) are still running, nobody
// is typing, and the context is big enough to be worth compacting.
//
// The engine pieces it uses: the classic Stop event, which lists the
// background work in flight at a turn's end; turn.start / turn.complete for
// when the main turn runs; $.session.compact, which is what /compact runs and
// which works only between turns; and the session.compact event, where the
// focus text naming the running tasks joins every compaction's instructions.

import type { EngineInterface, Register, Timer } from "claude-code";
import {
  decide,
  delayOf,
  FOCUS_MARKER,
  focusText,
  handoffText,
  isPersonsOrigin,
  LOG_CAP,
  mergeInstructions,
  nextWait,
  readConfig,
  SECOND,
  stateDirOf,
  tasksOf,
  type Config,
  type Decision,
  type Task,
  type Wait,
} from "./logic";

type State = {
  config: Config;
  sessionId?: string;
  dir?: string;
  isTurnRunning: boolean;
  turnStartedAt: number;
  /** What the main loop's last Stop reported in flight, and when. */
  stop?: { tasks: Task[]; at: number };
  /** The background work in flight at the last main turn end, and its ids. */
  tasks: Task[];
  lastIds: string[];
  wait?: Wait;
  lastCompactAt?: number;
  /** The context's size at the first response after that compaction, once known. */
  baseTokens?: number;
  baseTimer?: Timer;
  isCompacting: boolean;
  timer?: Timer;
  firstCheckAt: number;
  lastDeferReason?: string;
  /** Compactions the engine refused during this wait. */
  rejections: number;
};

/** Refusals in one wait before the plugin stops trying until the next wait. */
const MAX_REJECTIONS = 3;

const RUNNING_AGENT = ["pending", "running"];
const ENDED_AGENT = ["completed", "failed", "killed"];

function logPathOf(s: State): string | undefined {
  return s.dir && s.sessionId ? `${s.dir}/${s.sessionId}.jsonl` : undefined;
}

// $.fs has no append: each line is a read and a write, one at a time.
let writing: Promise<unknown> = Promise.resolve();

function log($: EngineInterface, s: State, fields: Record<string, unknown>): Promise<void> {
  const path = logPathOf(s);
  if (!path) return Promise.resolve();
  const run = async () => {
    const line = JSON.stringify({ at: new Date(await $.clock.now()).toISOString(), ...fields });
    let text = await $.fs.read(path).catch(() => "");
    if (text.length >= LOG_CAP) {
      await $.fs.rename(path, `${path}.1`).catch(() => undefined);
      text = "";
    }
    await $.fs.write(path, `${text}${line}\n`);
  };
  const done = writing.then(run, run);
  writing = done.catch(() => undefined);
  return done.catch(() => undefined);
}

function cancelTimer(s: State) {
  s.timer?.cancel();
  s.timer = undefined;
}

/** Drops subagents the engine already reports finished; keeps everything else as the Stop listed it. */
async function stillRunning($: EngineInterface, tasks: readonly Task[]): Promise<Task[]> {
  const agents = await $.agent.list().catch(() => []);
  const ended = new Set(agents.filter((a) => ENDED_AGENT.includes(a.taskStatus)).map((a) => a.id));
  return tasks.filter((t) => !ended.has(t.id));
}

/** For a compaction someone else started: the last Stop's list plus any agent running now that it misses. */
async function tasksNow($: EngineInterface, s: State): Promise<Task[]> {
  const listed = await stillRunning($, s.tasks);
  const agents = await $.agent.list().catch(() => []);
  const known = new Set(listed.map((t) => t.id));
  const extra: Task[] = agents
    .filter((a) => RUNNING_AGENT.includes(a.taskStatus) && !known.has(a.id) && a.parentId === undefined)
    .map((a) => ({ id: a.id, type: a.kind === "in_process_teammate" ? "teammate" : "subagent", description: a.description, agent_type: a.type }));
  return [...listed, ...extra];
}

async function contextTokens($: EngineInterface): Promise<number | undefined> {
  return (await $.session.usage().catch(() => undefined))?.context.tokens;
}

/** After a compaction the engine has no context size until the next response: looks each second for it. */
function measureBase($: EngineInterface, s: State) {
  s.baseTimer?.cancel();
  s.baseTimer = $.clock.every(SECOND, async () => {
    const tokens = await contextTokens($);
    if (tokens === undefined || !s.baseTimer) return;
    s.baseTimer.cancel();
    s.baseTimer = undefined;
    s.baseTokens = tokens;
  });
}

/** A compaction ran, this plugin's or another: what the next one is measured against starts over. */
function noteCompaction(s: State, at: number) {
  s.lastCompactAt = at;
  s.baseTokens = undefined;
  s.rejections = 0;
}

function schedule($: EngineInterface, s: State, ms: number) {
  cancelTimer(s);
  s.timer = $.clock.after(ms, () => void check($, s));
}

async function check($: EngineInterface, s: State) {
  s.timer = undefined;
  const now = await $.clock.now();
  const [isStopped, info, usage, box] = await Promise.all([
    s.dir ? $.fs.exists(`${s.dir}/STOP`).catch(() => false) : Promise.resolve(false),
    $.session.info().catch(() => undefined),
    $.session.usage().catch(() => undefined),
    $.prompt.read().catch(() => ({ text: "", cursor: 0 })),
  ]);
  if (s.lastCompactAt !== undefined) s.baseTokens ??= usage?.context.tokens;
  const decision: Decision = decide({
    config: s.config,
    isStopped,
    wait: s.wait,
    isTurnRunning: s.isTurnRunning,
    isCompacting: s.isCompacting,
    sessionStatus: info?.state?.status,
    waitingFor: info?.state?.waitingFor,
    draft: box.text,
    contextTokens: usage?.context.tokens,
    now,
    lastCompactAt: s.lastCompactAt,
    baseTokens: s.baseTokens,
    firstCheckAt: s.firstCheckAt,
  });
  const tokens = usage?.context.tokens;
  if (decision.action === "defer") {
    if (decision.reason !== s.lastDeferReason) {
      s.lastDeferReason = decision.reason;
      await log($, s, { event: "decision", action: "defer", reason: decision.reason, tokens, tasks: s.wait?.ids });
    }
    schedule($, s, decision.retryInMs);
    return;
  }
  if (decision.action === "skip") {
    await log($, s, { event: "decision", action: "skip", reason: decision.reason, tokens, tasks: s.wait?.ids });
    return;
  }
  await compact($, s, tokens ?? 0);
}

async function compact($: EngineInterface, s: State, tokens: number) {
  if (!s.wait) return;
  s.isCompacting = true;
  const now = await $.clock.now();
  try {
    const tasks = await stillRunning($, s.tasks);
    let handoffPath: string | undefined;
    if (s.config.handoff && s.dir && s.sessionId && tasks.length > 0) {
      handoffPath = `${s.dir}/${s.sessionId}.handoff.md`;
      await $.fs.write(handoffPath, handoffText(tasks, s.sessionId, now, tokens)).catch(() => {
        handoffPath = undefined;
      });
    }
    const instructions = s.config.focus ? focusText(tasks, handoffPath) : "";
    await log($, s, { event: "decision", action: "compact", tokens, tasks: tasks.map((t) => t.id), handoff: handoffPath });
    // The engine heads the line with the plugin's name.
    $.ui.log(
      `compacting while ${tasks.length} background task${tasks.length === 1 ? " is" : "s are"} running (${Math.round(tokens / 1000)}k tokens)`,
    );
    const result = await $.session.compact(instructions === "" ? {} : { instructions });
    if (result.skip !== undefined) {
      await log($, s, { event: "compact-skipped", reason: result.skip });
    } else {
      await log($, s, { event: "compacted", tokensBefore: result.tokensBefore, tokensAfter: result.tokensAfter });
    }
    noteCompaction(s, now);
  } catch (error) {
    // $.session.compact rejects while a turn runs: a notification or a queued
    // prompt started one first. That turn's end looks again.
    s.rejections++;
    await log($, s, {
      event: "compact-rejected",
      error: String(error).slice(0, 300),
      isTurnRunning: s.isTurnRunning,
      rejections: s.rejections,
    });
    if (!s.isTurnRunning && s.rejections < MAX_REJECTIONS) schedule($, s, s.config.recheckMs);
  } finally {
    s.isCompacting = false;
  }
}

export const register: Register = (on, options) => {
  const s: State = {
    config: readConfig(options, {}).config,
    isTurnRunning: false,
    turnStartedAt: 0,
    tasks: [],
    lastIds: [],
    isCompacting: false,
    firstCheckAt: 0,
    rejections: 0,
  };

  on("session.start", async ($, e, next) => {
    const result = await next(e);
    const [enabled, minTokens, delay, cooldown, xdg, home, profile, id] = await Promise.all([
      $.env.get("COMPACT_ON_WAIT"),
      $.env.get("COMPACT_ON_WAIT_MIN_TOKENS"),
      $.env.get("COMPACT_ON_WAIT_DELAY_SECONDS"),
      $.env.get("COMPACT_ON_WAIT_COOLDOWN_MINUTES"),
      $.env.get("XDG_STATE_HOME"),
      $.env.get("HOME"),
      $.env.get("USERPROFILE"),
      $.session.id(),
    ]);
    const { config, problems } = readConfig(options, {
      COMPACT_ON_WAIT: enabled,
      COMPACT_ON_WAIT_MIN_TOKENS: minTokens,
      COMPACT_ON_WAIT_DELAY_SECONDS: delay,
      COMPACT_ON_WAIT_COOLDOWN_MINUTES: cooldown,
    });
    // A headless run (claude -p, the SDK) has no person whose wait this fills.
    s.config = e.isInteractive ? config : { ...config, enabled: false };
    s.sessionId = id;
    s.dir = stateDirOf({ XDG_STATE_HOME: xdg, HOME: home, USERPROFILE: profile });
    if (problems.length > 0) {
      $.ui.toast(`compact-on-wait: ${problems.join("; ")}`);
      await log($, s, { event: "options-ignored", problems });
    }
    return result;
  });

  on("turn.start", async ($, e, next) => {
    if (e.agentId === undefined) {
      s.isTurnRunning = true;
      s.turnStartedAt = await $.clock.now();
      cancelTimer(s);
      if (s.lastCompactAt !== undefined && s.baseTokens === undefined) measureBase($, s);
    }
    return next(e);
  });

  // A prompt from the person ends the wait: they are here, and the turn it
  // starts is theirs. A task notification or a peer's message does not.
  on("prompt.submit", async ($, e, next) => {
    if (isPersonsOrigin(e.origin)) {
      cancelTimer(s);
      if (s.wait) await log($, s, { event: "wait-ended", reason: "the person sent a prompt", tasks: s.wait.ids });
      s.wait = undefined;
    }
    return next(e);
  }).catch(($, e, next) => next(e));

  // The main loop's Stop lists the background work still in flight.
  on("classic.Stop", async ($, e, next) => {
    if (e.agent_id === undefined) s.stop = { tasks: tasksOf(e.background_tasks), at: await $.clock.now() };
    return next(e);
  }).catch(($, e, next) => next(e));

  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    if (e.agentId !== undefined) return result;
    s.isTurnRunning = false;
    s.baseTimer?.cancel();
    s.baseTimer = undefined;
    const now = await $.clock.now();
    if (e.reason !== "answer" || e.isAborted) {
      // An interrupt means the person is here; an error or refusal is theirs to read.
      if (s.wait) await log($, s, { event: "wait-ended", reason: `the turn ended by ${e.isAborted ? "interrupt" : e.reason}` });
      s.wait = undefined;
      return result;
    }
    const stop = s.stop && s.stop.at >= s.turnStartedAt ? s.stop : undefined;
    const tasks = stop?.tasks ?? [];
    const ids = tasks.map((t) => t.id);
    const before = s.wait;
    s.wait = nextWait(s.wait, s.lastIds, tasks, now);
    if (s.wait !== before && s.wait?.startedAt === now) s.rejections = 0;
    s.tasks = tasks;
    s.lastIds = ids;
    if (s.wait === undefined) {
      if (ids.length > 0 || before)
        await log($, s, {
          event: "decision",
          action: "skip",
          reason: ids.length === 0 ? "no background work in flight" : "no new background work since the last turn",
          tasks: ids,
        });
      return result;
    }
    if (!s.config.enabled) {
      await log($, s, { event: "decision", action: "skip", reason: "disabled", tasks: ids });
      return result;
    }
    const delayMs = delayOf(s.wait, s.config);
    s.firstCheckAt = now + delayMs;
    s.lastDeferReason = undefined;
    schedule($, s, delayMs);
    return result;
  });

  // Every compaction of the main conversation while background work runs
  // (this plugin's, /compact, autocompact) is told to keep that work's ids.
  on("session.compact", async ($, e, next) => {
    let input = e;
    if (s.config.enabled && s.config.focus && e.agentId === undefined && e.trigger !== "precompute") {
      const tasks = e.instructions?.includes(FOCUS_MARKER) ? [] : await tasksNow($, s);
      const instructions = mergeInstructions(e.instructions, focusText(tasks));
      if (instructions !== e.instructions) input = { ...e, instructions };
    }
    const result = await next(input);
    if (e.agentId === undefined && e.trigger !== "precompute" && result.skip === undefined && !s.isCompacting) {
      // Someone else compacted: the cooldown and the growth count from here.
      noteCompaction(s, await $.clock.now());
    }
    return result;
  }).catch(($, e, next) => next(e));

  on("session.end", async ($, e, next) => {
    cancelTimer(s);
    s.baseTimer?.cancel();
    return next(e);
  });
};
