import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RateLimitView } from "../../shared/contracts";

// Claude does not write its remaining quota anywhere on disk — the number only
// exists server-side. Rather than read the user's credentials and call the API
// ourselves, we ask the vendor's own binary, the same way the Codex side asks
// `codex app-server` for `account/rateLimits/read`. The CLI owns the token, the
// refresh, and the endpoint; the notch only parses what it prints.

const USAGE_TIMEOUT_MS = 45_000;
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

  // Several weekly buckets can be printed at once — an overall one and a
  // per-model one. The tightest bucket is the one that will actually stop work,
  // so it is the one the notch shows.
  let tightest: RateLimitView | null = null;
  for (const match of output.matchAll(WEEK_LINE)) {
    const used = Math.max(0, Math.min(100, Number(match[2])));
    const candidate: RateLimitView = {
      id: `claude:weekly:${match[1]!.trim().toLowerCase().replace(/\s+/gu, "-")}`,
      label: `Claude · ${match[1]!.trim()}`,
      usedPercent: used,
      remainingPercent: 100 - used,
      resetsAt: parseResetStamp(match[3], now),
      windowMinutes: WEEK_WINDOW_MINUTES,
    };
    if (!tightest || candidate.usedPercent > tightest.usedPercent) tightest = candidate;
  }
  if (tightest) rates.push(tightest);

  return rates;
}

export interface ClaudeUsageReaderOptions {
  command?: string;
  run?: (command: string, args: string[]) => Promise<string>;
}

/**
 * Prefers the native build. Node will not `execFile` a `.cmd` shim without a
 * shell on Windows, and the notch is launched through Explorer so the npm
 * directory is not guaranteed to be on its PATH either.
 */
export function resolveClaudeCommand(home = os.homedir()): string {
  if (process.platform !== "win32") return "claude";

  const nativeRoot = path.join(home, "AppData", "Local", "Claude-3p", "claude-code");
  try {
    const versions = readdirSync(nativeRoot).sort().reverse();
    for (const version of versions) {
      const candidate = path.join(nativeRoot, version, "claude.exe");
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // No native build installed; fall through to the npm shim.
  }
  return path.join(home, "AppData", "Roaming", "npm", "claude.cmd");
}

function runCli(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: USAGE_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        // A `.cmd` shim only runs through a shell. Command and arguments are
        // fixed constants here, so nothing user-supplied reaches the shell.
        shell: command.toLowerCase().endsWith(".cmd"),
      },
      (error, stdout) => {
        if (error && !stdout) reject(error);
        else resolve(stdout);
      },
    );
  });
}

export class ClaudeUsageReader {
  readonly #command: string;
  readonly #run: (command: string, args: string[]) => Promise<string>;
  #inFlight: Promise<RateLimitView[]> | null = null;

  constructor(options: ClaudeUsageReaderOptions = {}) {
    this.#command = options.command ?? resolveClaudeCommand();
    this.#run = options.run ?? runCli;
  }

  /** Never runs two probes at once — each one spawns a CLI process. */
  async read(now = Date.now()): Promise<RateLimitView[]> {
    if (this.#inFlight) return this.#inFlight;
    this.#inFlight = this.#probe(now).finally(() => {
      this.#inFlight = null;
    });
    return this.#inFlight;
  }

  async #probe(now: number): Promise<RateLimitView[]> {
    try {
      const output = await this.#run(this.#command, [
        "-p",
        "/usage",
        "--no-session-persistence",
        "--output-format",
        "text",
      ]);
      return parseUsagePanel(output, now);
    } catch {
      // A missing CLI or a login prompt is not an error worth surfacing; the
      // gauge simply stays empty until the next probe.
      return [];
    }
  }
}
