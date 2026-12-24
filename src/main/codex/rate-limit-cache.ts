import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RateLimitView } from "../../shared/contracts";

// Version 1 carried no account, so a value from a previous login could be
// replayed after a switch. It is ignored rather than migrated.
const CACHE_VERSION = 2;

export interface CachedRateLimits {
  /** SHA-256 of the account the values were read for. */
  accountKey: string;
  observedAt: number;
  rateLimits: RateLimitView[];
}

export interface RateLimitCacheStore {
  load(): CachedRateLimits | null;
  save(snapshot: CachedRateLimits): void;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseRateLimit(value: unknown): RateLimitView | null {
  const rate = asObject(value);
  if (!rate || typeof rate.id !== "string" || typeof rate.label !== "string") return null;
  const usedPercent = asNumber(rate.usedPercent);
  const remainingPercent = asNumber(rate.remainingPercent);
  const resetsAt = rate.resetsAt === null ? null : asNumber(rate.resetsAt);
  const windowMinutes = rate.windowMinutes === null ? null : asNumber(rate.windowMinutes);
  if (usedPercent === null || remainingPercent === null) return null;
  if (rate.resetsAt !== null && resetsAt === null) return null;
  if (rate.windowMinutes !== null && windowMinutes === null) return null;
  return {
    id: rate.id,
    label: rate.label,
    usedPercent,
    remainingPercent,
    resetsAt,
    windowMinutes,
  };
}

export class RateLimitCache implements RateLimitCacheStore {
  readonly #filePath: string;

  constructor(filePath = path.join(os.homedir(), ".codex", "codex-notch-rate-limits.json")) {
    this.#filePath = filePath;
  }

  load(): CachedRateLimits | null {
    try {
      const payload = asObject(JSON.parse(readFileSync(this.#filePath, "utf8")));
      if (payload?.version !== CACHE_VERSION) return null;
      const accountKey = typeof payload.accountKey === "string" && payload.accountKey ? payload.accountKey : null;
      const observedAt = asNumber(payload.observedAt);
      const rawRates = Array.isArray(payload.rateLimits) ? payload.rateLimits : [];
      const rateLimits = rawRates
        .map(parseRateLimit)
        .filter((rate): rate is RateLimitView => rate !== null);
      return accountKey && observedAt !== null && rateLimits.length
        ? { accountKey, observedAt, rateLimits }
        : null;
    } catch {
      return null;
    }
  }

  save(snapshot: CachedRateLimits): void {
    if (!snapshot.rateLimits.length || !snapshot.accountKey) return;
    const temporaryPath = `${this.#filePath}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(this.#filePath), { recursive: true });
      writeFileSync(temporaryPath, JSON.stringify({
        version: CACHE_VERSION,
        accountKey: snapshot.accountKey,
        observedAt: snapshot.observedAt,
        rateLimits: snapshot.rateLimits,
      }), { encoding: "utf8", mode: 0o600 });
      try {
        renameSync(temporaryPath, this.#filePath);
      } catch {
        rmSync(this.#filePath, { force: true });
        renameSync(temporaryPath, this.#filePath);
      }
    } catch {
      try {
        rmSync(temporaryPath, { force: true });
      } catch {
        // Cache persistence is best-effort and must never take down the notch.
      }
    }
  }
}
