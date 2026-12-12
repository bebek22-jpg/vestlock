import { describe, expect, it } from "vitest";

import {
  durationToMs,
  formatAda,
  isPkhHex,
  isTxHash,
  parseAdaToLovelace,
  scheduleFrom,
  shorten,
} from "./lib.js";

describe("parseAdaToLovelace", () => {
  it("parses whole and fractional ADA", () => {
    expect(parseAdaToLovelace("5")).toBe(5_000_000n);
    expect(parseAdaToLovelace("1.5")).toBe(1_500_000n);
    expect(parseAdaToLovelace("0.000001")).toBe(1n);
    expect(parseAdaToLovelace(" 2.25 ")).toBe(2_250_000n);
  });

  it("rejects junk, excess precision, and zero", () => {
    expect(() => parseAdaToLovelace("abc")).toThrow();
    expect(() => parseAdaToLovelace("1.0000001")).toThrow();
    expect(() => parseAdaToLovelace("-1")).toThrow();
    expect(() => parseAdaToLovelace("0")).toThrow();
    expect(() => parseAdaToLovelace("")).toThrow();
  });
});

describe("formatAda", () => {
  it("formats and trims", () => {
    expect(formatAda(5_000_000n)).toBe("5");
    expect(formatAda(1_500_000n)).toBe("1.5");
    expect(formatAda(1n)).toBe("0.000001");
    expect(formatAda(0n)).toBe("0");
  });

  it("round-trips with parseAdaToLovelace", () => {
    for (const ada of ["0.1", "3.141592", "100", "1234567.89"]) {
      expect(formatAda(parseAdaToLovelace(ada))).toBe(ada);
    }
  });
});

describe("scheduleFrom", () => {
  it("builds start < end < recovery", () => {
    const s = scheduleFrom(1_000, 600_000, 60_000);
    expect(s).toEqual({ startTime: 1_000, endTime: 601_000, recoveryTime: 661_000 });
  });

  it("rejects non-positive spans", () => {
    expect(() => scheduleFrom(1_000, 0, 60_000)).toThrow();
    expect(() => scheduleFrom(1_000, 60_000, 0)).toThrow();
    expect(() => scheduleFrom(0, 60_000, 60_000)).toThrow();
  });
});

describe("durationToMs", () => {
  it("converts units", () => {
    expect(durationToMs(10, "minutes")).toBe(600_000);
    expect(durationToMs(2, "hours")).toBe(7_200_000);
    expect(durationToMs(30, "days")).toBe(2_592_000_000);
    expect(durationToMs(1.5, "hours")).toBe(5_400_000);
  });

  it("rejects non-positive values", () => {
    expect(() => durationToMs(0, "days")).toThrow();
    expect(() => durationToMs(Number.NaN, "days")).toThrow();
  });
});

describe("hash checks", () => {
  it("recognizes payment key hashes and tx hashes", () => {
    expect(isPkhHex("a".repeat(56))).toBe(true);
    expect(isPkhHex("a".repeat(55))).toBe(false);
    expect(isTxHash("0123456789abcdef".repeat(4))).toBe(true);
    expect(isTxHash("xyz")).toBe(false);
  });

  it("shortens long values only", () => {
    expect(shorten("22de5b9b3db7c2e9f7cef943")).toBe("22de5b9b…cef943");
    expect(shorten("short")).toBe("short");
  });
});
