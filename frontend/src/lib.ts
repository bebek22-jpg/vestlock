// Pure helpers for the VestLock frontend — no Mesh / DOM imports, so they
// unit-test in Node (see lib.test.ts).

export const LOVELACE_PER_ADA = 1_000_000n;

/** Parse a decimal ADA amount ("5", "1.5", "0.000001") into lovelace. */
export function parseAdaToLovelace(input: string): bigint {
  const trimmed = input.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) {
    throw new Error(
      `Invalid ADA amount "${input}": use a number with at most 6 decimal places.`,
    );
  }
  const [whole, frac = ""] = trimmed.split(".");
  const lovelace =
    BigInt(whole!) * LOVELACE_PER_ADA + BigInt(frac.padEnd(6, "0") || "0");
  if (lovelace <= 0n) throw new Error("Amount must be greater than zero.");
  return lovelace;
}

/** Format lovelace as a trimmed decimal ADA string (1500000n → "1.5"). */
export function formatAda(lovelace: bigint): string {
  const sign = lovelace < 0n ? "-" : "";
  const abs = lovelace < 0n ? -lovelace : lovelace;
  const whole = abs / LOVELACE_PER_ADA;
  const frac = (abs % LOVELACE_PER_ADA).toString().padStart(6, "0");
  const trimmed = frac.replace(/0+$/, "");
  return trimmed ? `${sign}${whole}.${trimmed}` : `${sign}${whole}`;
}

export type Schedule = {
  startTime: number;
  endTime: number;
  recoveryTime: number;
};

/**
 * A vesting schedule starting at `startTime` (POSIX ms): linear release over
 * `durationMs`, locker recovery opening `recoveryDelayMs` after the end.
 * The validator requires startTime < endTime < recoveryTime.
 */
export function scheduleFrom(
  startTime: number,
  durationMs: number,
  recoveryDelayMs: number,
): Schedule {
  if (!Number.isFinite(startTime) || startTime <= 0) {
    throw new Error("Start time must be a valid timestamp.");
  }
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error("Vesting duration must be greater than zero.");
  }
  if (!Number.isFinite(recoveryDelayMs) || recoveryDelayMs <= 0) {
    throw new Error("Recovery delay must be greater than zero.");
  }
  const endTime = startTime + durationMs;
  return { startTime, endTime, recoveryTime: endTime + recoveryDelayMs };
}

/** Duration units offered by the lock form, in milliseconds. */
export const DURATION_UNITS = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
} as const;
export type DurationUnit = keyof typeof DURATION_UNITS;

export function durationToMs(value: number, unit: DurationUnit): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Duration must be a positive number.");
  }
  return Math.round(value * DURATION_UNITS[unit]);
}

/** A 56-hex-char payment key hash. */
export function isPkhHex(input: string): boolean {
  return /^[0-9a-fA-F]{56}$/.test(input.trim());
}

/** A 64-hex-char transaction hash. */
export function isTxHash(input: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(input.trim());
}

/** Shorten a hash/address for display: "22de5b9b…bb1". */
export function shorten(value: string, head = 8, tail = 6): string {
  return value.length <= head + tail + 1
    ? value
    : `${value.slice(0, head)}…${value.slice(-tail)}`;
}
