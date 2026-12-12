import {
  assertLockValue,
  cancelParts,
  claimParts,
  lockParts,
  requiredRemainder,
  slotStart,
  sortVestingBundle,
  vestedQuantity,
  vestingScript,
  vestingScriptAddress,
  type Credential,
  type VestedAsset,
  type VestingDatum,
} from "@contracts-library/meshjs";
import {
  applyCborEncoding,
  BuiltTx,
  deserializeDatum,
  IFetcher,
  ISubmitter,
  NetworkInput,
  resolveScriptHash,
  TxBuilder,
  TxWallet,
  UTxO,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

/** Structural shape of Mesh's deserialized `Data` (JSON form). */
type RawData = {
  constructor?: bigint | number | string;
  fields?: RawData[];
  bytes?: string;
  int?: bigint | number;
  list?: RawData[];
};

function asConstr(d: unknown, index: number, what: string): RawData[] {
  const r = d as RawData | null;
  if (!r || r.constructor === undefined || Number(r.constructor) !== index || !Array.isArray(r.fields)) {
    throw new Error(`Invalid vesting datum: expected ${what} (constr ${index})`);
  }
  return r.fields;
}

function asBytes(d: unknown, what: string): string {
  const r = d as RawData | null;
  if (!r || typeof r.bytes !== "string") {
    throw new Error(`Invalid vesting datum: expected ${what} as bytes`);
  }
  return r.bytes;
}

function asInt(d: unknown, what: string): number {
  const r = d as RawData | null;
  if (!r || (typeof r.int !== "bigint" && typeof r.int !== "number")) {
    throw new Error(`Invalid vesting datum: expected ${what} as int`);
  }
  return Number(r.int);
}

function decodeCredential(d: unknown): Credential {
  const r = d as RawData | null;
  const index = r?.constructor === undefined ? -1 : Number(r.constructor);
  if (index === 0) return { kind: "key", hash: asBytes(r?.fields?.[0], "credential hash") };
  if (index === 1) return { kind: "script", hash: asBytes(r?.fields?.[0], "credential hash") };
  throw new Error("Invalid vesting datum: unknown credential constructor");
}

/**
 * Decode an inline datum CBOR (as carried by a vesting UTxO's `plutusData`)
 * back into a `VestingDatum`. Inverse of the library's `vestingDatumToData`.
 * Throws on malformed input — a datum that does not parse is not a vesting
 * instance.
 */
export function decodeVestingDatum(cbor: string): VestingDatum {
  const fields = asConstr(deserializeDatum(cbor), 0, "VestingDatum");
  if (fields.length !== 6) {
    throw new Error(
      `Invalid vesting datum: expected 6 fields, got ${fields.length}`,
    );
  }
  const vestingRaw = fields[2] as RawData | null;
  const vesting = (vestingRaw?.list ?? []).map((entry) => {
    const f = asConstr(entry, 0, "VestedAsset");
    if (f.length !== 3) {
      throw new Error(`Invalid vesting datum: VestedAsset needs 3 fields`);
    }
    return {
      policyId: asBytes(f[0], "asset policy"),
      assetName: asBytes(f[1], "asset name"),
      total: BigInt(asInt(f[2], "asset total")),
    };
  });
  return {
    beneficiary: decodeCredential(fields[0]),
    locker: decodeCredential(fields[1]),
    vesting,
    startTime: asInt(fields[3], "startTime"),
    endTime: asInt(fields[4], "endTime"),
    recoveryTime: asInt(fields[5], "recoveryTime"),
  };
}

// Core, framework-agnostic bindings for the VestLock linear-vesting contract.
// This module has no Node-only dependencies (no `fs`), so it is safe to import
// in a browser frontend as well as a backend. The on-chain blueprint is bundled
// in at build time from ../blueprint/plutus.json (see scripts/bundle-blueprint.mjs),
// so the contract always knows its validator — consumers never supply it.
//
// The off-chain builders come from `@contracts-library/meshjs` (v0.2.0) and
// target the library's pinned linear-vesting script. The bundled blueprint is
// verified against that script on construction: this project's on-chain
// component compiles the same reference validator with the same compiler, so
// the two must agree — a mismatch fails fast instead of building transactions
// for the wrong script address.

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** The script hash of the linear-vesting validator (Plutus V3). */
export const VESTING_SCRIPT_HASH =
  "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1";

/** Re-exported schedule/datum helpers from the ContractsLibrary. */
export {
  assertLockValue,
  requiredRemainder,
  sortVestingBundle,
  vestedQuantity,
  vestingScriptAddress,
};
export type { Credential, VestedAsset, VestingDatum };

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

// Aiken prefixes validator titles with their module name, e.g.
// "linear_vesting.linear_vesting.spend". We match on the
// "<validator>.<purpose>" suffix so the lookup is independent of the module
// (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** Pull the `linear_vesting` spend validator out of a blueprint. */
export function getVestingValidator(blueprint: Blueprint): string {
  return findValidator(blueprint, "linear_vesting.spend");
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The VestLock validator bundled at build time. Throws if none was bundled —
 * build the on-chain component and run the off-chain `just build`.
 */
export function getBundledValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return getVestingValidator(bundledBlueprint);
}

/**
 * Verify the bundled blueprint's validator is the ContractsLibrary
 * linear-vesting script the off-chain builders target. Compares script hashes
 * (the blueprint carries single-CBOR code while Mesh hashes the double-CBOR
 * form, so the bundled code is encoded first — exactly as the library's
 * `vestingScript()` does). Throws on mismatch — a drifted blueprint must never
 * silently build transactions for another script address.
 */
export function verifyBlueprintMatchesLibrary(blueprint: Blueprint): void {
  const bundledCode = getVestingValidator(blueprint);
  const bundledHash = resolveScriptHash(
    applyCborEncoding(bundledCode),
    LANGUAGE_VERSION,
  );
  const libraryHash = resolveScriptHash(vestingScript().code, LANGUAGE_VERSION);
  if (bundledHash !== libraryHash) {
    throw new Error(
      `Bundled blueprint drifted from the ContractsLibrary vesting script: ` +
        `blueprint ${bundledHash} != library ${libraryHash}. Rebuild on-chain.`,
    );
  }
  if (bundledHash !== VESTING_SCRIPT_HASH) {
    throw new Error(
      `Bundled validator hash ${bundledHash} != expected ${VESTING_SCRIPT_HASH}.`,
    );
  }
}

/**
 * Where the contract reads the chain and sends transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both.
 */
export type VestingProvider = IFetcher & ISubmitter;

export type VestingContractInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give a MeshWallet the same provider object: its UTxO reads are cached for
   * 10 s, and a submit through this provider clears that cache.
   */
  provider: VestingProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs: a MeshWallet (backend)
   * or a CIP-30 wallet API (frontend).
   */
  wallet: TxWallet;
};

/**
 * How far in the past claim/cancel validity lower bounds are set.
 *
 * The bound is derived from the local wall clock, but the submitting node
 * judges it against its own slot clock. If the local clock runs ahead of
 * the node's (observed ~12 s on preprod from the build VM), a bound of
 * "now" lands in a future slot and the ledger refuses the transaction
 * (OutsideValidityIntervalUTxO). Backdating the bound is safe: a claim
 * simply vests as of the bound (the remainder stays locked and claimable
 * later), and a cancel bound only has to exceed recovery_time.
 */
const VALIDITY_SKEW_MS = 90_000;

export class VestingContract {
  private readonly provider: VestingProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly networkId: 0 | 1;

  constructor(input: VestingContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the scripts' execution
    // units with Mesh's local evaluator: no provider evaluation endpoint needed.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.networkId = input.network === "mainnet" ? 1 : 0;
    // Fail fast if the bundled on-chain validator drifted from the script the
    // ContractsLibrary builders target.
    if (bundledBlueprint !== null) verifyBlueprintMatchesLibrary(bundledBlueprint);
    else getBundledValidator(); // throws with guidance when no blueprint exists
  }

  /**
   * The vesting script address for this network. Pure: no wallet or network
   * access, so it is safe to call from a frontend to preview an address.
   */
  vestingAddress(): string {
    return vestingScriptAddress(this.networkId);
  }

  /**
   * Build a transaction that locks a vesting instance: the bundle described
   * by `datum` at the vesting script address with an inline datum. The
   * builder enforces a well-formed schedule (`startTime < endTime <
   * recoveryTime`), a sorted bundle, full coverage of every `total`, and no
   * unprotected surplus. Returns the built, UNSIGNED transaction: `await
   * built.sign()` then `await built.submit()` (the wallet signs), or hand
   * `built.tx` to your own signer.
   */
  lockVesting = async (datum: VestingDatum): Promise<BuiltTx> => {
    return this.builder.build(lockParts({ datum, networkId: this.networkId }), {
      payer: this.wallet,
    });
  };

  /**
   * Build a transaction that claims the vested portion of `vestingUtxo` for
   * its beneficiary. Before `endTime` the required remainder stays locked in
   * a continuing output under the same datum (handled by the builder); at or
   * after `endTime` the whole bundle is released to the payer's change
   * address. The wallet must be the beneficiary (or hold its authorizer).
   * Returns the built, UNSIGNED transaction, as `lockVesting` does.
   */
  claimVesting = async (
    vestingUtxo: UTxO,
    datum: VestingDatum,
  ): Promise<BuiltTx> => {
    return this.builder.build(
      claimParts({
        vestingUtxo,
        datum,
        validFrom: slotStart(
          this.builder,
          Math.max(Date.now() - VALIDITY_SKEW_MS, datum.startTime),
        ),
      }),
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that recovers the remainder of `vestingUtxo` for its
   * locker. Only valid strictly after `datum.recoveryTime` — a transaction
   * built earlier will fail on-chain (correctly). The wallet must be the
   * locker (or hold its authorizer). Returns the built, UNSIGNED
   * transaction, as `lockVesting` does.
   */
  cancelVesting = async (
    vestingUtxo: UTxO,
    datum: VestingDatum,
  ): Promise<BuiltTx> => {
    return this.builder.build(
      cancelParts({
        vestingUtxo,
        datum,
        validFrom: slotStart(
          this.builder,
          Math.max(Date.now() - VALIDITY_SKEW_MS, datum.recoveryTime + 1_000),
        ),
      }),
      { payer: this.wallet },
    );
  };

  /**
   * Find the vesting UTxO produced by a `lockVesting` transaction: the output
   * carrying an inline datum (the one locked at the vesting script address).
   */
  getVestingUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.plutusData !== undefined);
  };
}
