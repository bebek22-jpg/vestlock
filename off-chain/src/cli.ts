import { resolvePaymentKeyHash } from "@meshsdk/core";

import { decodeVestingDatum, getBundledValidator, hasBundledBlueprint } from "./contract.js";
import {
  createVestingContractFromEnv,
  loadEnv,
  topupOnDevnet,
} from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the `lock` / `claim` /
// `cancel` commands. It submits real transactions when the blueprint is bundled
// and the required environment variables are present, and degrades to guidance
// otherwise. The blueprint is bundled from ../blueprint/plutus.json before this
// runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                              # status: blueprint + env readiness
//   npx tsx src/cli.ts lock <beneficiaryPkh> <lovelace> <days>
//   npx tsx src/cli.ts claim <lockTxHash>
//   npx tsx src/cli.ts cancel <lockTxHash>
//
// Lock schedule: vesting starts now, ends in <days> days, and the locker may
// recover the remainder <days> days after that (recovery = end + <days>).
// `claim` / `cancel` re-read the datum from the lock UTxO's inline datum, so
// no schedule arguments are needed after locking.

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const validator = getBundledValidator();
  console.log("Bundled on-chain blueprint:");
  console.log(`  linear_vesting (spend): ${validator.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready.");
    console.log("Run a transaction:");
    console.log("  npx tsx src/cli.ts lock <beneficiaryPkh> <lovelace> <days>");
    console.log("  npx tsx src/cli.ts claim <lockTxHash>");
    console.log("  npx tsx src/cli.ts cancel <lockTxHash>");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function lock(
  beneficiaryPkh: string,
  lovelace: string,
  days: string,
): Promise<void> {
  const env = requireEnv();
  const { contract, wallet, provider } = await createVestingContractFromEnv({ env });

  if (!/^[0-9a-f]{56}$/.test(beneficiaryPkh)) {
    throw new Error("beneficiaryPkh must be a 56-hex-char payment key hash");
  }
  const total = BigInt(lovelace);
  const daysMs = Number(days) * 24 * 60 * 60 * 1000;
  if (!(total > 0n) || !Number.isFinite(daysMs) || daysMs <= 0) {
    throw new Error("lock needs a positive lovelace amount and a positive day count");
  }

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  const now = Date.now();
  const datum = {
    beneficiary: { kind: "key" as const, hash: beneficiaryPkh },
    locker: { kind: "key" as const, hash: resolvePaymentKeyHash(address) },
    vesting: [{ policyId: "", assetName: "", total }],
    startTime: now,
    endTime: now + daysMs,
    recoveryTime: now + 2 * daysMs,
  };

  const built = await contract.lockVesting(datum);
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;

  console.log(`Locked ${total} lovelace for ${beneficiaryPkh.slice(0, 12)}…`);
  console.log(`  script: ${contract.vestingAddress()}`);
  console.log(`  tx: ${txHash}`);
  console.log(`  vests ${new Date(datum.startTime).toISOString()} → ${new Date(datum.endTime).toISOString()}`);
  console.log(`  recoverable after ${new Date(datum.recoveryTime).toISOString()}`);
  console.log("Claim it with:");
  console.log(`  npx tsx src/cli.ts claim ${txHash}`);
}

async function claimOrCancel(lockTxHash: string, action: "claim" | "cancel"): Promise<void> {
  const env = requireEnv();
  const { contract } = await createVestingContractFromEnv({ env });

  const vestingUtxo = await contract.getVestingUtxo(lockTxHash);
  if (vestingUtxo === undefined) {
    throw new Error(
      `No vesting UTxO (output with an inline datum) found in tx ${lockTxHash}.`,
    );
  }
  const datum = decodeVestingDatum(vestingUtxo.output.plutusData!);

  if (action === "cancel" && Date.now() <= datum.recoveryTime) {
    console.log(
      `Too early to cancel: recovery opens ${new Date(datum.recoveryTime).toISOString()} ` +
        `(now ${new Date().toISOString()}). Nothing submitted.`,
    );
    return;
  }

  const built =
    action === "claim"
      ? await contract.claimVesting(vestingUtxo, datum)
      : await contract.cancelVesting(vestingUtxo, datum);
  await built.sign();
  await built.submit();

  console.log(
    action === "claim"
      ? "Vested portion claimed; remainder stays locked under the same datum."
      : "Remainder recovered by the locker; vesting instance closed.",
  );
  console.log(`  tx: ${built.txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "lock":
      if (args.length < 3) {
        throw new Error("usage: lock <beneficiaryPkh> <lovelace> <days>");
      }
      await lock(args[0]!, args[1]!, args[2]!);
      break;
    case "claim":
      if (args.length < 1) {
        throw new Error("usage: claim <lockTxHash>");
      }
      await claimOrCancel(args[0]!, "claim");
      break;
    case "cancel":
      if (args.length < 1) {
        throw new Error("usage: cancel <lockTxHash>");
      }
      await claimOrCancel(args[0]!, "cancel");
      break;
    default:
      throw new Error(`Unknown command "${command}". Use: status | lock | claim | cancel`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
