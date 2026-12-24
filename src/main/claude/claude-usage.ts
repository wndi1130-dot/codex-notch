import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RateLimitView } from "../../shared/contracts";

// Claude does not write its remaining quota anywhere on disk — the number only
// exists server-side. Rather than read the user's credentials and call the API
// ourselves, we ask the vendor's own binary, the same way the Codex side asks
// `codex app-server` for `account/rateLimits/read`. The CLI owns the token, the
// refresh, and the endpoint; the notch only parses what it prints.

// The limits arrive within ~10s, but `/usage` prints nothing until its local
// "what's contributing" scan over recent transcripts ends, which took 24s to
// over 2 minutes on 09-28. A 45s cap killed every probe and left the gauge blank.
const USAGE_TIMEOUT_MS = 150_000;
const SESSION_WINDOW_MINUTES = 5 * 60;
const WEEK_WINDOW_MINUTES = 7 * 24 * 60;

const SESSION_LINE = /^Current session:\s*(\d+)%\s*used(?:\s*·\s*resets\s*([^\n]+?))?\s*$/mu;
const WEEK_LINE = /^Current week \(([^)]+)\):\s*(\d+)%\s*used(?:\s*·\s*resets\s*([^\n]+?))?\s*$/gmu;

const MONTHS = [
  "jan", "feb", "mar", "apr", "may", "jun",
  "jul", "aug", "sep", "oct", "nov", "dec",
];

/**
 * Turns `Aug 5, 6am (Asia/Seoul)` into an epoch. The CLI prints the reset in the
 * machine's own zone, so a local Date is the right reading; an unparseable or
 * already-past stamp becomes null rather than a wrong countdown.
 */
export function parseResetStamp(value: string | undefined, now: number): number | null {
  if (!value) return null;
  const match = value.match(/^([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)/iu);
  if (!match) return null;
  const month = MONTHS.indexOf(match[1]!.toLowerCase());
  const day = Number(match[2]);
  const minute = Number(match[4] ?? 0);
  let hour = Number(match[3]) % 12;
  if (match[5]!.toLowerCase() === "pm") hour += 12;
  if (month < 0 || !Number.isFinite(day)) return null;

  const reference = new Date(now);
  const candidate = new Date(reference.getFullYear(), month, day, hour, minute, 0, 0);
  // A reset printed for January while it is December belongs to next year.
  if (candidate.getTime() < now - 24 * 60 * 60_000) candidate.setFullYear(reference.getFullYear() + 1);
  const stamp = candidate.getTime();
  return Number.isFinite(stamp) ? stamp : null;
}

export function parseUsagePanel(output: string, now: number): RateLimitView[] {
  const rates: RateLimitView[] = [];

  const session = output.match(SESSION_LINE);
  if (session) {
    const used = Math.max(0, Math.min(100, Number(session[1])));
    rates.push({
      id: "claude:session",
      label: "Claude · 세션",
      usedPercent: used,
      remainingPercent: 100 - used,
      resetsAt: parseResetStamp(session[2], now),
      windowMinutes: SESSION_WINDOW_MINUTES,
    });
  }

  // Every weekly bucket is kept: the overall one is what the gauge shows, and a
  // per-model bucket matters when the session is actually running that model.
  const weekly: RateLimitView[] = [];
  for (const match of output.matchAll(WEEK_LINE)) {
    const name = match[1]!.trim();
    const used = Math.max(0, Math.min(100, Number(match[2])));
    weekly.push({
      id: `claude:weekly:${name.toLowerCase().replace(/\s+/gu, "-")}`,
      label: `Claude · ${name}`,
      usedPercent: used,
      remainingPercent: 100 - used,
      resetsAt: parseResetStamp(match[3], now),
      windowMinutes: WEEK_WINDOW_MINUTES,
    });
  }
  // Overall first — `primaryRate()` takes the first weekly it finds, and the
  // weekly ceiling is the number the user asked the notch to carry.
  weekly.sort((left, right) => Number(isOverallWeekly(right)) - Number(isOverallWeekly(left)));
  return [...weekly, ...rates];
}

/** `Current week (all models)` rather than a single model's slice of it. */
export function isOverallWeekly(rate: RateLimitView): boolean {
  return rate.id === "claude:weekly:all-models";
}

/**
 * Keeps the overall weekly ceiling, plus the bucket for the model this session
 * is actually running — a Fable session burns a Fable-only allowance that the
 * overall number does not show.
 */
export function selectClaudeRates(rates: RateLimitView[], model: string | null): RateLimitView[] {
  const modelId = (model ?? "").toLowerCase();
  const chosen: RateLimitView[] = [];
  for (const rate of rates) {
    if (rate.windowMinutes !== WEEK_WINDOW_MINUTES) continue;
    if (isOverallWeekly(rate)) {
      chosen.push(rate);
      continue;
    }
    const name = rate.id.slice("claude:weekly:".length);
    if (name && modelId.includes(name)) chosen.push(rate);
  }
  const session = rates.find((rate) => rate.id === "claude:session");
  if (session) chosen.push(session);
  return chosen;
}

export interface ClaudeUsageReaderOptions {
  command?: string;
  run?: (command: string, args: string[]) => Promise<string>;
  /** One line per probe, so a blank gauge can be explained after the fact. */
  log?: (line: string) => void;
}

const USAGE_LOG_MAX_BYTES = 256 * 1024;

/** Appends timestamped lines to `%LOCALAPPDATA%\codex-notch\claude-usage.log`, starting over past 256KB. */
export function claudeUsageLogFile(
  filePath = path.join(
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
    "codex-notch",
    "claude-usage.log",
  ),
): (line: string) => void {
  return (line) => {
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      const entry = `${new Date().toISOString()} ${line}\n`;
      let size = 0;
      try { size = statSync(filePath).size; } catch {}
      if (size > USAGE_LOG_MAX_BYTES) writeFileSync(filePath, entry, "utf8");
      else appendFileSync(filePath, entry, "utf8");
    } catch {
      // A log that cannot be written must never break the probe.
    }
  };
}

function describeProbeError(error: unknown): string {
  const failure = error as { killed?: boolean; signal?: string | null; code?: unknown };
  if (failure?.killed || failure?.signal) return `timeout signal=${failure.signal ?? "?"}`;
  return `error ${String(failure?.code ?? (error instanceof Error ? error.message : error))}`;
}

/**
 * Prefers the native build. Node will not `execFile` a `.cmd` shim without a
 * shell on Windows, and the notch is launched through Explorer so the npm
 * directory is not guaranteed to be on its PATH either.
 */
// Directory names are versions, and a string sort puts "2.1.9" above "2.1.219".
function compareVersionsDescending(left: string, right: string): number {
  const a = left.split(".").map((part) => Number.parseInt(part, 10));
  const b = right.split(".").map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (Number.isNaN(b[index]) ? -1 : b[index] ?? 0) - (Number.isNaN(a[index]) ? -1 : a[index] ?? 0);
    if (difference) return difference;
  }
  return right.localeCompare(left);
}

// The desktop app keeps its current build under Roaming; Claude-3p is where older
// installs put it and may still hold a stale version.
//
// The Store (MSIX) desktop app writes that Roaming folder into its own package
// cache, and only processes inside the package see it at the Roaming path. The
// notch started from the Startup folder after a reboot runs outside, so it read
// the real folder instead: no desktop build there, only the stale Claude-3p one,
// and the gauge stayed blank until the notch was relaunched from inside.
function nativeClaudeRoots(home: string): string[] {
  const roots = [
    path.join(home, "AppData", "Roaming", "Claude", "claude-code"),
    path.join(home, "AppData", "Local", "Claude-3p", "claude-code"),
  ];
  const packages = path.join(home, "AppData", "Local", "Packages");
  try {
    for (const entry of readdirSync(packages)) {
      if (entry.startsWith("Claude_")) {
        roots.push(path.join(packages, entry, "LocalCache", "Roaming", "Claude", "claude-code"));
      }
    }
  } catch {
    // No Store install on this machine.
  }
  return roots;
}

export function resolveClaudeCommand(home = os.homedir()): string {
  if (process.platform !== "win32") return "claude";

  const builds: Array<{ version: string; executable: string }> = [];
  for (const root of nativeClaudeRoots(home)) {
    try {
      for (const version of readdirSync(root)) {
        const executable = path.join(root, version, "claude.exe");
        if (existsSync(executable)) builds.push({ version, executable });
      }
    } catch {
      // This root is not installed; the other one or the npm shim still may be.
    }
  }
  builds.sort((left, right) => compareVersionsDescending(left.version, right.version));
  return builds[0]?.executable ?? path.join(home, "AppData", "Roaming", "npm", "claude.cmd");
}

// Credentials in the environment outrank the subscription login, and /usage only
// shows plan limits for that login: with an API key the CLI prints a cost table,
// and a setup token lacks the profile scope. A notch started by the desktop app
// never had these, but one started at logon inherits the user's variables.
const LOGIN_OVERRIDE_VARIABLES = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);

/** The probe's environment: everything except variables that bypass the subscription login. */
export function usageProbeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    // Windows treats variable names case-insensitively.
    if (!LOGIN_OVERRIDE_VARIABLES.has(name.toUpperCase())) copy[name] = value;
  }
  return copy;
}

function runCli(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        timeout: USAGE_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: usageProbeEnv(),
        // A `.cmd` shim only runs through a shell. Command and arguments are
        // fixed constants here, so nothing user-supplied reaches the shell.
        shell: command.toLowerCase().endsWith(".cmd"),
      },
      (error, stdout) => {
        if (error && !stdout) reject(error);
        else resolve(stdout);
      },
    );
    // `-p` otherwise waits 3s for piped input that never comes.
    child.stdin?.end();
  });
}

export class ClaudeUsageReader {
  readonly #command: string;
  readonly #run: (command: string, args: string[]) => Promise<string>;
  readonly #log: (line: string) => void;
  #inFlight: Promise<RateLimitView[]> | null = null;
  // Whose login the running probe started under. `/usage` prints no account, so
  // the panel is only ever an answer for the account that was current when the
  // process was spawned.
  #inFlightAccount: string | null | undefined = undefined;

  constructor(options: ClaudeUsageReaderOptions = {}) {
    this.#command = options.command ?? resolveClaudeCommand();
    this.#run = options.run ?? runCli;
    this.#log = options.log ?? (() => {});
  }

  /**
   * Never runs two probes at once — each one spawns a CLI process.
   *
   * `accountKey` is the login the caller is asking about. A probe that is already
   * running belongs to the account it started under, so a different login must not
   * join it: the panel it prints is the old account's quota and filing it under the
   * new one is exactly the stale number this feature exists to prevent. That caller
   * waits for the probe to finish and then gets one of its own, which keeps the
   * single-process rule intact.
   */
  async read(now = Date.now(), accountKey?: string | null): Promise<RateLimitView[]> {
    if (this.#inFlight) {
      if (this.#inFlightAccount === accountKey) return this.#inFlight;
      // A failed probe still has to clear the slot before the retry starts.
      return this.#inFlight.catch(() => []).then(() => this.read(now, accountKey));
    }
    this.#inFlightAccount = accountKey;
    this.#inFlight = this.#probe(now).finally(() => {
      this.#inFlight = null;
      this.#inFlightAccount = undefined;
    });
    return this.#inFlight;
  }

  async #probe(now: number): Promise<RateLimitView[]> {
    const startedAt = Date.now();
    const done = (outcome: string) =>
      this.#log(`probe ${Date.now() - startedAt}ms ${outcome} cmd=${this.#command}`);
    try {
      const output = await this.#run(this.#command, [
        "-p",
        "/usage",
        "--no-session-persistence",
        "--strict-mcp-config",
        // No settings files: the probe skips the user's hooks and plugins, which
        // cost ~110MB and seconds per read, and /usage answers the same without them.
        // The `=` form keeps the empty value intact through a `.cmd` shell too.
        "--setting-sources=",
        "--output-format",
        "text",
      ]);
      const rates = parseUsagePanel(output, now);
      done(rates.length ? `ok n=${rates.length}` : `empty-parse stdout=${Buffer.byteLength(output)}`);
      return rates;
    } catch (error) {
      // A missing CLI or a login prompt is not an error worth surfacing; the
      // gauge simply stays empty until the next probe.
      done(describeProbeError(error));
      return [];
    }
  }
}
