import { describe, expect, it } from "vitest";
import { serializeData } from "@meshsdk/core";
import { vestingDatumToData } from "@contracts-library/meshjs";

import {
  assertLockValue,
  decodeVestingDatum,
  getBundledValidator,
  getVestingValidator,
  hasBundledBlueprint,
  requiredRemainder,
  sortVestingBundle,
  VestingContract,
  VESTING_SCRIPT_HASH,
  vestedQuantity,
  vestingScriptAddress,
  verifyBlueprintMatchesLibrary,
  bundledBlueprint,
  type VestingDatum,
} from "./contract.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so these run only once the on-chain component
// has been built. They need no wallet or network — script derivation, hash
// verification, and schedule math are pure.

// Single-asset (ada) schedule: 100 lovelace over [1000, 2000], recovery 3000.
const DATUM: VestingDatum = {
  beneficiary: { kind: "key", hash: "11".repeat(28) },
  locker: { kind: "key", hash: "44".repeat(28) },
  vesting: [{ policyId: "", assetName: "", total: 100n }],
  startTime: 1000,
  endTime: 2000,
  recoveryTime: 3000,
};

const bundled = hasBundledBlueprint();

describe("VestLock off-chain", () => {
  it.runIf(bundled)("bundles the linear_vesting spend validator", () => {
    const code = getBundledValidator();
    expect(code.length).toBeGreaterThan(0);
    expect(getVestingValidator(bundledBlueprint!)).toBe(code);
  });

  it.runIf(bundled)(
    "bundled blueprint matches the ContractsLibrary vesting script",
    () => {
      expect(() => verifyBlueprintMatchesLibrary(bundledBlueprint!)).not.toThrow();
    },
  );

  it("derives the vesting script address for testnets", () => {
    // Pure derivation does not touch these; cast for the offline test.
    const contract = new VestingContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preprod",
    });
    expect(contract.vestingAddress()).toBe(vestingScriptAddress(0));
    expect(contract.vestingAddress().startsWith("addr_test")).toBe(true);
    // The script hash is the pinned ContractsLibrary validator hash.
    expect(VESTING_SCRIPT_HASH).toBe(
      "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1",
    );
  });

  it("vestedQuantity: 0 at/before start, half at midpoint, full at/after end", () => {
    expect(vestedQuantity(100n, 1000, 2000, 500)).toBe(0n);
    expect(vestedQuantity(100n, 1000, 2000, 1000)).toBe(0n);
    expect(vestedQuantity(100n, 1000, 2000, 1500)).toBe(50n);
    expect(vestedQuantity(100n, 1000, 2000, 2000)).toBe(100n);
    expect(vestedQuantity(100n, 1000, 2000, 5000)).toBe(100n);
  });

  it("requiredRemainder: half must stay locked at the midpoint", () => {
    expect(requiredRemainder(DATUM, 1500)).toEqual([
      { policyId: "", assetName: "", total: 50n },
    ]);
    expect(requiredRemainder(DATUM, 2000)).toEqual([]);
    expect(requiredRemainder(DATUM, 1000)).toEqual([
      { policyId: "", assetName: "", total: 100n },
    ]);
  });

  it("sortVestingBundle orders by (policyId, assetName)", () => {
    const unsorted = [
      { policyId: "ab".repeat(28), assetName: "TOKEN", total: 10n },
      { policyId: "", assetName: "", total: 100n },
    ];
    expect(sortVestingBundle(unsorted)).toEqual([
      { policyId: "", assetName: "", total: 100n },
      { policyId: "ab".repeat(28), assetName: "TOKEN", total: 10n },
    ]);
  });

  it("decodeVestingDatum round-trips the library encoder", () => {
    const multi: VestingDatum = {
      ...DATUM,
      vesting: [
        { policyId: "", assetName: "", total: 100n },
        { policyId: "ab".repeat(28), assetName: "544f4b454e", total: 10n },
      ],
    };
    const cbor = serializeData(vestingDatumToData(multi));
    expect(decodeVestingDatum(cbor)).toEqual(multi);
    expect(() => decodeVestingDatum("00")).toThrow();
  });

  it("assertLockValue rejects a shortfall and accepts full coverage", () => {
    // minLovelace 0 keeps this test about bundle coverage only.
    expect(() =>
      assertLockValue(
        DATUM,
        [{ unit: "lovelace", quantity: "50" }],
        { minLovelace: 0n },
      ),
    ).toThrow();
    expect(() =>
      assertLockValue(
        DATUM,
        [{ unit: "lovelace", quantity: "100" }],
        { minLovelace: 0n },
      ),
    ).not.toThrow();
  });
});
