import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, resolvePaymentKeyHash, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, VestingContract, type VestingDatum } from "./contract.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test: a full lock → partial claim → cancel round-trip
// against a real local devnet (Yaci DevKit). It is gated so it runs ONLY when a
// devnet is available and the on-chain blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f test/Justfile dev`, or
//     exported by the testing component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package — only the unit-tested `contract.ts` does.
//
// NOTE (2026-12-10): the devnet cannot start on this VM — the cell DNS
// resolves `localhost` to the gateway (198.18.24.185), which SYN-accepts every
// TCP connect, so yaci-cli's port-availability check reports all ports busy.
// See BUILD-LOG.md. This test is therefore exercised on preprod instead until
// the environment is fixed; it stays intact for normal infrastructure.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set). The top-level `just test`
// also runs this suite standalone with no devnet (blank INDEXER_URL) before the
// devnet phase; that skip is expected and must stay green. So strict mode fails
// only when the devnet is up yet the round-trip still can't run (e.g. the
// on-chain blueprint wasn't bundled) — a real, actionable breakage.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("VestLock round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until a submitted tx is on-chain (its outputs are queryable). The
 * indexer returns 404 for a not-yet-included tx, so tolerate errors and retry.
 */
async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet — keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

/** Current chain time in POSIX ms, from the devnet's latest block. */
async function chainNowMs(provider: YaciProvider): Promise<number> {
  const block = (await provider.get("blocks/latest")) as { time?: number };
  const t = Number(block?.time);
  if (!Number.isFinite(t)) throw new Error("devnet returned no latest block time");
  return t * 1000;
}

(canRun ? describe : describe.skip)("VestLock round-trip on a Yaci devnet", () => {
  it("locks, partially claims, then cancels after recovery", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // A fresh throwaway wallet — no seed phrase needed, the devnet faucet funds
    // it. (brew() returns the mnemonic words; tolerate string or string[].)
    // The same wallet plays locker and beneficiary in this round-trip.
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    const pkh = resolvePaymentKeyHash(address);

    // Fund from the faucet: a small UTxO usable as collateral + a large one to
    // spend. NOTE: Yaci's topup amount is in ADA, not lovelace. Wait until both
    // UTxOs are indexed before building a transaction.
    await provider.addressTopup(address, "10"); // 10 ADA (collateral)
    await provider.addressTopup(address, "10000"); // 10,000 ADA (funds)
    await poll(
      () => provider.fetchAddressUTxOs(address),
      (utxos) => utxos.length >= 2,
    );

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );
    const contract = new VestingContract({ provider, network, wallet });

    // Short schedule so the whole round-trip fits in the test timeout:
    // 100 ADA vesting over 60 s, recoverable 60 s after that.
    const now = await chainNowMs(provider);
    const datum: VestingDatum = {
      beneficiary: { kind: "key", hash: pkh },
      locker: { kind: "key", hash: pkh },
      vesting: [{ policyId: "", assetName: "", total: 100_000_000n }],
      startTime: now,
      endTime: now + 60_000,
      recoveryTime: now + 120_000,
    };

    // Lock: 100 ADA at the vesting script address with an inline datum.
    const lock = await contract.lockVesting(datum);
    await lock.sign();
    await lock.submit();
    await confirmed(provider, lock.txHash);

    const vestingUtxo = await contract.getVestingUtxo(lock.txHash);
    expect(vestingUtxo, "the lock tx should produce a vesting UTxO").toBeDefined();

    // Partial claim: wait a few seconds so something has vested, then claim.
    // The continuation must keep the unvested remainder under the same datum.
    await wait(10_000);
    const claim = await contract.claimVesting(vestingUtxo!, datum);
    await claim.sign();
    await claim.submit();
    await confirmed(provider, claim.txHash);
    expect(claim.txHash).toMatch(/^[0-9a-f]{64}$/);

    const continuation = await contract.getVestingUtxo(claim.txHash);
    expect(
      continuation,
      "a partial claim must leave a continuing vesting UTxO",
    ).toBeDefined();

    // Cancel: wait until the chain passes recovery_time, then recover the rest.
    await poll(() => chainNowMs(provider), (t) => t > datum.recoveryTime, 150, 1000);
    const cancel = await contract.cancelVesting(continuation!, datum);
    await cancel.sign();
    await cancel.submit();
    await confirmed(provider, cancel.txHash);
    expect(cancel.txHash).toMatch(/^[0-9a-f]{64}$/);

    // After cancel, no vesting UTxO may remain from the cancel tx.
    const leftover = await contract.getVestingUtxo(cancel.txHash);
    expect(leftover, "cancel must leave no continuing vesting UTxO").toBeUndefined();
  }, 300_000);
});
