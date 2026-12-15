/**
 * MSE buffers live in memory. A buffer target expressed only in seconds is
 * harmless at 1080p and enormous at a 64 Mbps 2160p rung: fifty seconds is
 * about 400 MB before the back buffer is counted, which is how a manual 4K
 * pick can die on a SourceBuffer quota instead of merely buffering.
 *
 * The cap below limits buffered bytes, never the chosen quality. A manual
 * rung stays selected; it simply keeps fewer seconds of that rung in memory.
 */
export const DASH_BUFFER_BUDGET_BYTES = 192 * 1024 * 1024;
export const DASH_BACK_BUFFER_BUDGET_BYTES = 64 * 1024 * 1024;

const MIN_FORWARD_BUFFER_SECONDS = 8;
const MIN_BACK_BUFFER_SECONDS = 5;

export function cappedDashBufferSeconds(
  requestedSeconds: number,
  bitrateBitsPerSecond: number | null | undefined,
  budgetBytes: number = DASH_BUFFER_BUDGET_BYTES,
): number {
  if (!Number.isFinite(requestedSeconds) || requestedSeconds <= 0) return MIN_FORWARD_BUFFER_SECONDS;
  if (!bitrateBitsPerSecond || !Number.isFinite(bitrateBitsPerSecond) || bitrateBitsPerSecond <= 0) {
    return requestedSeconds;
  }
  const secondsWithinBudget = (budgetBytes * 8) / bitrateBitsPerSecond;
  return Math.max(MIN_FORWARD_BUFFER_SECONDS, Math.min(requestedSeconds, secondsWithinBudget));
}

export function cappedDashBackBufferSeconds(
  requestedSeconds: number,
  bitrateBitsPerSecond: number | null | undefined,
): number {
  if (!Number.isFinite(requestedSeconds) || requestedSeconds <= 0) return MIN_BACK_BUFFER_SECONDS;
  if (!bitrateBitsPerSecond || !Number.isFinite(bitrateBitsPerSecond) || bitrateBitsPerSecond <= 0) {
    return requestedSeconds;
  }
  const secondsWithinBudget = (DASH_BACK_BUFFER_BUDGET_BYTES * 8) / bitrateBitsPerSecond;
  return Math.max(MIN_BACK_BUFFER_SECONDS, Math.min(requestedSeconds, secondsWithinBudget));
}
