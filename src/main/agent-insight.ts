import type { UsageSlice } from "../shared/contracts";

/**
 * Inference over what the two agents already report: when a quota bucket runs
 * out, whether a session has gone quiet mid-tool, and where the tokens went.
 *
 * Everything here is pure — the clock, the readings, and the limits are all
 * passed in — so each rule can be tested exactly and neither vendor's service
 * has to grow a second copy of it.
 */

/** One reading of a single rate bucket. */
export interface RateObservation {
  observedAt: number;
  remainingPercent: number;
}

/** Per-bucket ring size. Long enough to span hours, small enough to never grow. */
export const RATE_HISTORY_LIMIT = 24;
/** Readings closer together than this are dropped, so a burst cannot flood the ring. */
export const RATE_SAMPLE_INTERVAL_MS = 5 * 60_000;
/** Two readings a few seconds apart describe noise, not a burn rate. */
export const MIN_OBSERVATION_SPAN_MS = 10 * 60_000;
export const STALL_THRESHOLD_MS = 5 * 60_000;

const MIN_OBSERVATIONS = 2;
// Readings older than this describe a burn that has already stopped mattering.
const RECENT_WINDOW_MS = 6 * 60 * 60_000;
// Percent is reported in whole numbers, so a real refill moves it far more than this.
const REFILL_EPSILON = 0.5;
const OTHER_SLICE_ID = "other";
const OTHER_SLICE_LABEL = "기타";

/**
 * Appends a reading to a bucket's ring, or returns the same array untouched when
 * the reading carries nothing new. The caller can compare references to learn
 * whether anything changed.
 */
export function appendRateObservation(
  history: RateObservation[],
  next: RateObservation,
  limit = RATE_HISTORY_LIMIT,
): RateObservation[] {
  if (!Number.isFinite(next.observedAt) || !Number.isFinite(next.remainingPercent)) return history;
  const last = history[history.length - 1];
  if (!last) return [next];
  if (next.observedAt <= last.observedAt) return history;
  // A refill opens a new window; readings from the old one describe a bucket
  // that no longer exists, so they must not be regressed against.
  if (next.remainingPercent > last.remainingPercent + REFILL_EPSILON) return [next];
  if (next.observedAt - last.observedAt < RATE_SAMPLE_INTERVAL_MS) return history;
  const appended = [...history, next];
  return appended.length > limit ? appended.slice(appended.length - limit) : appended;
}

/**
 * Projects the epoch at which the observed drain empties this bucket, or null
 * when the history cannot support a number.
 *
 * Method: ordinary least squares over the readings inside a recent window — the
 * newest samples dominate because older ones simply fall out of the window, which
 * is enough weighting without fitting the noise. The level comes from the last
 * real reading rather than the fitted intercept, so the estimate can never
 * contradict the percentage on screen.
 */
export function projectExhaustion(
  history: readonly RateObservation[],
  now: number,
  resetsAt: number | null = null,
): number | null {
  const samples = history
    .filter(
      (entry) =>
        Number.isFinite(entry.observedAt) &&
        Number.isFinite(entry.remainingPercent) &&
        entry.observedAt >= now - RECENT_WINDOW_MS,
    )
    .sort((left, right) => left.observedAt - right.observedAt);
  if (samples.length < MIN_OBSERVATIONS) return null;

  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  if (last.observedAt - first.observedAt < MIN_OBSERVATION_SPAN_MS) return null;
  // An empty bucket is a fact the gauge already shows, not something to project.
  if (last.remainingPercent <= 0) return null;

  let meanX = 0;
  let meanY = 0;
  for (const entry of samples) {
    meanX += entry.observedAt / samples.length;
    meanY += entry.remainingPercent / samples.length;
  }
  let covariance = 0;
  let variance = 0;
  for (const entry of samples) {
    const deltaX = entry.observedAt - meanX;
    covariance += deltaX * (entry.remainingPercent - meanY);
    variance += deltaX * deltaX;
  }
  if (variance <= 0) return null;

  const burnPercentPerMs = -(covariance / variance);
  // Flat or refilling: nothing is being consumed, so nothing runs out.
  if (burnPercentPerMs <= 0) return null;

  const exhaustsAt = last.observedAt + last.remainingPercent / burnPercentPerMs;
  if (!Number.isFinite(exhaustsAt)) return null;
  // A projection already in the past means the drain stopped after the last
  // reading. Reporting it — or clamping it to `now`, which would rewrite the
  // snapshot on every tick — says less than saying nothing.
  if (exhaustsAt <= now) return null;
  // Past the reset the window refills, so this bucket does not empty inside it.
  if (resetsAt !== null && exhaustsAt >= resetsAt) return null;
  return Math.round(exhaustsAt);
}

/** The last record a transcript wrote, and whether it was an unanswered tool call. */
export interface LastRecordSignal {
  at: number;
  awaitingTool: boolean;
  /** The session finished, stopped, or errored — silence after that is expected. */
  settled: boolean;
}

/**
 * Reports the epoch at which a session went quiet mid-tool.
 *
 * This is an inference, never a reported state. A long build, a hung command and
 * an approval nobody answered look identical from outside the transcript; all
 * this says is that the last record written was a tool call and nothing has
 * followed it for STALL_THRESHOLD_MS. Callers must phrase it as observed silence.
 */
export function detectStall(lastRecord: LastRecordSignal | null, now: number): number | null {
  if (!lastRecord || !lastRecord.awaitingTool || lastRecord.settled) return null;
  if (!Number.isFinite(lastRecord.at) || lastRecord.at <= 0) return null;
  return now - lastRecord.at >= STALL_THRESHOLD_MS ? lastRecord.at : null;
}

/** One measured spend, before it is grouped. */
export interface UsageEntry {
  label: string;
  tokens: number;
}

/**
 * Groups measured spend by label, largest first, and folds everything past
 * `limit` into a single remainder so the shares always add up to the whole.
 */
export function attributeUsage(entries: readonly UsageEntry[], limit: number): UsageSlice[] {
  const byLabel = new Map<string, number>();
  for (const entry of entries) {
    const label = entry.label.trim();
    if (!label || !Number.isFinite(entry.tokens) || entry.tokens <= 0) continue;
    byLabel.set(label, (byLabel.get(label) ?? 0) + entry.tokens);
  }

  let total = 0;
  for (const tokens of byLabel.values()) total += tokens;
  if (total <= 0) return [];

  const ranked = [...byLabel.entries()].sort(
    (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
  );
  const head = ranked.slice(0, Math.max(1, Math.trunc(limit)));
  let remainder = 0;
  for (const [, tokens] of ranked.slice(head.length)) remainder += tokens;

  const slices: UsageSlice[] = head.map(([label, tokens]) => ({
    id: label,
    label,
    tokens,
    share: tokens / total,
  }));
  if (remainder > 0) {
    slices.push({
      id: OTHER_SLICE_ID,
      label: OTHER_SLICE_LABEL,
      tokens: remainder,
      share: remainder / total,
    });
  }
  return slices;
}
