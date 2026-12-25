// The decisions compact-on-wait makes, as pure functions: no engine calls, so
// the same file runs inside the plugin and under `node --test`.

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

export type Config = {
  /** Off: the plugin does nothing at all (no compaction, no focus text). */
  enabled: boolean;
  /** Smallest context, in tokens, worth compacting. */
  minTokens: number;
  /** How long after the turn ends to look again before compacting. */
  delayMs: number;
  /** Least time between two compactions this plugin starts. */
  cooldownMs: number;
  /** How often to look again while something holds the compaction off. */
  recheckMs: number;
  /** How long a wait may hold the compaction off before the plugin gives up on it. */
  maxDeferMs: number;
  /** Add the running background tasks to every compaction's instructions. */
  focus: boolean;
  /** Write the running tasks to a handoff file before compacting. */
  handoff: boolean;
};

export const DEFAULTS: Config = {
  enabled: true,
  minTokens: 100_000,
  delayMs: 5 * SECOND,
  cooldownMs: 10 * MINUTE,
  recheckMs: 15 * SECOND,
  maxDeferMs: 30 * MINUTE,
  focus: true,
  handoff: true,
};

/** The environment variables the plugin reads; each overrides its setting. */
export type Env = {
  COMPACT_ON_WAIT?: string;
  COMPACT_ON_WAIT_MIN_TOKENS?: string;
  COMPACT_ON_WAIT_DELAY_SECONDS?: string;
  COMPACT_ON_WAIT_COOLDOWN_MINUTES?: string;
};

type Options = Readonly<Record<string, unknown>>;

const ON = ["1", "on", "true", "yes"];
const OFF = ["0", "off", "false", "no"];

function readBoolean(
  name: string,
  given: unknown,
  fallback: boolean,
  problems: string[],
): boolean {
  if (given === undefined || given === "") return fallback;
  if (typeof given === "boolean") return given;
  const word = String(given).trim().toLowerCase();
  if (ON.includes(word)) return true;
  if (OFF.includes(word)) return false;
  problems.push(`${name} ${JSON.stringify(given)} is not on or off; using ${fallback ? "on" : "off"}`);
  return fallback;
}

function readNumber(
  name: string,
  given: unknown,
  fallback: number,
  min: number,
  problems: string[],
): number {
  if (given === undefined || given === "") return fallback;
  const value = Number(given);
  if (!Number.isFinite(value) || value < min) {
    problems.push(`${name} ${JSON.stringify(given)} must be a number of at least ${min}; using ${fallback}`);
    return fallback;
  }
  return value;
}

/**
 * The settings (`userConfig` options) with the environment over them. A value
 * that does not parse keeps its default and is named in `problems`.
 */
export function readConfig(
  options: Options,
  env: Env,
): { config: Config; problems: string[] } {
  const problems: string[] = [];
  const enabledSetting = readBoolean("enabled", options.enabled, DEFAULTS.enabled, problems);
  const minSetting = readNumber("minTokens", options.minTokens, DEFAULTS.minTokens, 0, problems);
  const delaySetting = readNumber("delaySeconds", options.delaySeconds, DEFAULTS.delayMs / SECOND, 0, problems);
  const cooldownSetting = readNumber(
    "cooldownMinutes",
    options.cooldownMinutes,
    DEFAULTS.cooldownMs / MINUTE,
    0,
    problems,
  );
  const config: Config = {
    ...DEFAULTS,
    enabled: readBoolean("COMPACT_ON_WAIT", env.COMPACT_ON_WAIT, enabledSetting, problems),
    minTokens: Math.floor(
      readNumber("COMPACT_ON_WAIT_MIN_TOKENS", env.COMPACT_ON_WAIT_MIN_TOKENS, minSetting, 0, problems),
    ),
    delayMs:
      readNumber("COMPACT_ON_WAIT_DELAY_SECONDS", env.COMPACT_ON_WAIT_DELAY_SECONDS, delaySetting, 0, problems) *
      SECOND,
    cooldownMs:
      readNumber(
        "COMPACT_ON_WAIT_COOLDOWN_MINUTES",
        env.COMPACT_ON_WAIT_COOLDOWN_MINUTES,
        cooldownSetting,
        0,
        problems,
      ) * MINUTE,
    focus: readBoolean("focusInstructions", options.focusInstructions, DEFAULTS.focus, problems),
    handoff: readBoolean("handoffFile", options.handoffFile, DEFAULTS.handoff, problems),
  };
  return { config, problems };
}

/** One background task as the Stop hook reports it in flight. */
export type Task = {
  id: string;
  type: string;
  status?: string;
  description?: string;
  command?: string;
  agent_type?: string;
  name?: string;
};

/** The background tasks in flight at a turn's end, without duplicate ids. */
export function tasksOf(reported: readonly Task[] | undefined): Task[] {
  const seen = new Set<string>();
  const tasks: Task[] = [];
  for (const task of reported ?? []) {
    if (typeof task?.id !== "string" || task.id === "" || seen.has(task.id)) continue;
    seen.add(task.id);
    tasks.push(task);
  }
  return tasks;
}

/** Work that ends by itself and reports back, unlike a shell or monitor that may run all day. */
const REPORTS_BACK = ["subagent", "workflow"];

/**
 * A wait on background work: it starts at the first turn end that has work in
 * flight which was not in flight at the turn end before, and goes on while any
 * of its work is still in flight. New work that starts during a wait joins it.
 * A prompt the person sends ends it (the caller drops it). The turn that
 * answers them starts a new one while a subagent or workflow still runs; a
 * long-lived shell such as a dev server stays one wait, not one per turn.
 */
export type Wait = {
  ids: string[];
  startedAt: number;
  /** All of its work was already running before the person's last prompt: they may still be here. */
  isResumed?: boolean;
};

export function nextWait(
  wait: Wait | undefined,
  lastIds: readonly string[],
  tasks: readonly Task[],
  now: number,
): Wait | undefined {
  const ids = tasks.map((task) => task.id);
  if (ids.length === 0) return undefined;
  if (wait && wait.ids.some((id) => ids.includes(id))) return { ids, startedAt: wait.startedAt };
  if (ids.some((id) => !lastIds.includes(id))) return { ids, startedAt: now };
  return tasks.some((task) => REPORTS_BACK.includes(task.type)) ? { ids, startedAt: now, isResumed: true } : undefined;
}

/** Least delay for a resumed wait: the person was just here and may reply. */
export const RESUMED_DELAY = MINUTE;

export function delayOf(wait: Wait, config: Config): number {
  return wait.isResumed ? Math.max(config.delayMs, RESUMED_DELAY) : config.delayMs;
}

/** What the plugin sees when it looks, some seconds after the turn ended. */
export type Snapshot = {
  config: Config;
  /** A STOP file sits in the plugin's state folder. */
  isStopped: boolean;
  wait: Wait | undefined;
  isTurnRunning: boolean;
  isCompacting: boolean;
  /** The engine's session status: `waiting` means a dialog or prompt waits on the person. */
  sessionStatus?: "busy" | "waiting" | "idle";
  waitingFor?: string;
  /** Text typed in the prompt box and not sent. */
  draft: string;
  /** Input tokens of the last response: the context's size. */
  contextTokens: number | undefined;
  now: number;
  lastCompactAt: number | undefined;
  /** The context's size at the first response after the last compaction. */
  baseTokens?: number;
  /** When the first look of this wait ran. */
  firstCheckAt: number;
};

export type Decision =
  | { action: "compact" }
  | { action: "skip"; reason: string }
  | { action: "defer"; reason: string; retryInMs: number };

const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;

export function decide(s: Snapshot): Decision {
  if (!s.config.enabled) return { action: "skip", reason: "disabled" };
  if (s.isStopped) return { action: "skip", reason: "STOP file present" };
  if (!s.wait) return { action: "skip", reason: "no wait on background work" };
  if (s.isCompacting) return { action: "skip", reason: "a compaction is already running" };
  if (s.isTurnRunning) return { action: "skip", reason: "a turn is running" };
  if (s.contextTokens === undefined) return { action: "skip", reason: "context size unknown" };
  if (s.contextTokens < s.config.minTokens)
    return { action: "skip", reason: `context ${k(s.contextTokens)} is below the ${k(s.config.minTokens)} minimum` };
  // The summary, system prompt and tools stay in the context, so a session can
  // sit above the minimum right after a compaction. Another one pays only once
  // the conversation has grown again.
  if (s.lastCompactAt !== undefined) {
    const grown = s.contextTokens - (s.baseTokens ?? s.contextTokens);
    if (grown < s.config.minTokens / 2)
      return { action: "skip", reason: `context grew ${k(grown)} since the last compaction, under ${k(s.config.minTokens / 2)}` };
  }

  const held = holdOf(s);
  if (held === undefined) return { action: "compact" };
  if (s.now - s.firstCheckAt >= s.config.maxDeferMs)
    return { action: "skip", reason: `gave up after ${Math.round(s.config.maxDeferMs / MINUTE)} min: ${held.reason}` };
  return { action: "defer", ...held };
}

function holdOf(s: Snapshot): { reason: string; retryInMs: number } | undefined {
  if (s.sessionStatus === "waiting")
    return { reason: `waiting on the person (${s.waitingFor ?? "dialog"})`, retryInMs: s.config.recheckMs };
  if (s.draft.trim() !== "") return { reason: "the prompt box holds unsent text", retryInMs: s.config.recheckMs };
  if (s.lastCompactAt !== undefined && s.now - s.lastCompactAt < s.config.cooldownMs) {
    const left = s.config.cooldownMs - (s.now - s.lastCompactAt);
    return { reason: `cooldown, ${Math.ceil(left / SECOND)} s left`, retryInMs: Math.max(left, SECOND) };
  }
  return undefined;
}

/** Marks text this plugin added to a compaction's instructions. */
export const FOCUS_MARKER = "[compact-on-wait]";

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export function taskLine(task: Task): string {
  const what = clip(task.description || task.name || task.command || "", 160);
  const extra = [
    task.agent_type ? `agent type ${task.agent_type}` : undefined,
    task.command && task.command !== task.description ? `command: ${clip(task.command, 120)}` : undefined,
  ].filter((x) => x !== undefined);
  return `- ${task.type} ${task.id}${what ? `: ${what}` : ""}${extra.length > 0 ? ` (${extra.join("; ")})` : ""}`;
}

/** The focus text a compaction gets while background work is still running. */
export function focusText(tasks: readonly Task[], handoffPath?: string): string {
  if (tasks.length === 0) return "";
  return [
    `${FOCUS_MARKER} Background work is still running. It reports back by itself after this compaction:`,
    ...tasks.map(taskLine),
    "Keep each task's id and purpose in the summary. After the compaction, wait for these tasks' completion notifications; do not start them again and do not redo their work.",
    ...(handoffPath ? [`The same list is saved at ${handoffPath}.`] : []),
  ].join("\n");
}

/** Instructions with the focus text added once, after any the caller gave. */
export function mergeInstructions(given: string | undefined, focus: string): string | undefined {
  if (focus === "") return given;
  if (given?.includes(FOCUS_MARKER)) return given;
  return given && given.trim() !== "" ? `${given}\n\n${focus}` : focus;
}

/** The handoff file written before a compaction this plugin starts. */
export function handoffText(tasks: readonly Task[], sessionId: string, at: number, tokens: number): string {
  return [
    "# compact-on-wait handoff",
    "",
    `Session ${sessionId}, written ${new Date(at).toISOString()} before an automatic compaction at ${k(tokens)} tokens.`,
    "",
    "Background tasks still running. Wait for their notifications; do not start them again:",
    "",
    ...tasks.map(taskLine),
    "",
  ].join("\n");
}

/**
 * Whether a prompt came from the person (typed, sent from a phone, an SDK
 * host's turn, a Slack ping, or a plugin speaking as them), as opposed to a
 * task notification, a schedule, another agent or a plugin's own message.
 */
export function isPersonsOrigin(origin: { kind: string; asUser?: boolean } | undefined): boolean {
  if (!origin) return false;
  return (
    origin.kind === "composer" ||
    origin.kind === "bridge" ||
    origin.kind === "sdk" ||
    origin.kind === "slack-ping" ||
    (origin.kind === "plugin" && origin.asUser === true)
  );
}

/** The private folder for the log, handoff files and the STOP file. */
export function stateDirOf(env: { XDG_STATE_HOME?: string; HOME?: string; USERPROFILE?: string }): string | undefined {
  const base = env.XDG_STATE_HOME?.trim()
    ? env.XDG_STATE_HOME.trim()
    : env.HOME?.trim()
      ? `${env.HOME.trim()}/.local/state`
      : env.USERPROFILE?.trim()
        ? `${env.USERPROFILE.trim()}/.local/state`
        : undefined;
  return base === undefined ? undefined : `${base.replace(/[\\/]+$/, "")}/claude-compact-on-wait`;
}

/** A log of this size moves to `<log>.1`, so one session keeps at most about twice this. */
export const LOG_CAP = 512 * 1024;
