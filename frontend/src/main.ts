import {
  BlockfrostProvider,
  BrowserWallet,
  resolvePaymentKeyHash,
  type UTxO,
} from "@meshsdk/core";
import {
  VESTING_SCRIPT_HASH,
  VestingContract,
  decodeVestingDatum,
  requiredRemainder,
  vestedQuantity,
  vestingScriptAddress,
  type VestingDatum,
} from "vestlock-off-chain";

import {
  durationToMs,
  formatAda,
  isPkhHex,
  isTxHash,
  parseAdaToLovelace,
  scheduleFrom,
  shorten,
  type DurationUnit,
} from "./lib.js";

// VestLock frontend — Cardano preprod only (network id 0).
// Chain access goes through a Blockfrost-compatible provider whose key is
// supplied by whoever runs the app (frontend/.env.local, see .env.example);
// signing is done by the connected CIP-30 wallet. All transaction building
// reuses the off-chain VestingContract (ContractsLibrary MeshJS builders).

const NETWORK = "preprod" as const;
const NETWORK_ID = 0 as const;
const EXPLORER_TX = "https://preprod.cardanoscan.io/transaction/";
const SESSION_KEY = "vestlock.providerKey";
const SAVED_LOCKS_KEY = "vestlock.locks";

type ProviderKind = "demeter" | "blockfrost";

let provider: BlockfrostProvider | null = null;
let providerLabel = "not configured";
let wallet: BrowserWallet | null = null;
let walletAddress = "";
let walletPkh = "";
let contract: VestingContract | null = null;
let inspected: { txHash: string; utxo: UTxO; datum: VestingDatum } | null =
  null;

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

function log(message: string, kind: "info" | "ok" | "error" = "info"): void {
  const status = $("status");
  const p = document.createElement("p");
  if (kind !== "info") p.className = kind;
  p.textContent = message;
  status.prepend(p);
}

function logTx(action: string, txHash: string): void {
  const status = $("status");
  const p = document.createElement("p");
  p.className = "ok";
  p.append(`${action} submitted: `);
  const a = document.createElement("a");
  a.href = EXPLORER_TX + txHash;
  a.target = "_blank";
  a.rel = "noreferrer";
  a.textContent = shorten(txHash, 12, 8);
  p.append(a);
  status.prepend(p);
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

// --- Provider ---------------------------------------------------------------

function makeProvider(kind: ProviderKind, key: string): BlockfrostProvider {
  return kind === "demeter"
    ? new BlockfrostProvider(
        `https://${key}.cardano-${NETWORK}.blockfrost-m1.demeter.run/api/v0`,
      )
    : new BlockfrostProvider(key);
}

function setProvider(kind: ProviderKind, key: string, source: string): void {
  provider = makeProvider(kind, key);
  providerLabel = `${kind === "demeter" ? "Demeter" : "Blockfrost"} (${source})`;
  $("provider-status").textContent = providerLabel;
  $("provider-warning").hidden = true;
  rebuildContract();
  refreshButtons();
}

function initProvider(): void {
  const demeter = import.meta.env.DEMETER_API_KEY?.trim();
  const blockfrost = import.meta.env.BLOCKFROST_API_KEY?.trim();
  if (demeter) return setProvider("demeter", demeter, ".env.local");
  if (blockfrost) return setProvider("blockfrost", blockfrost, ".env.local");

  const saved = sessionStorage.getItem(SESSION_KEY);
  if (saved) {
    try {
      const { kind, key } = JSON.parse(saved) as {
        kind: ProviderKind;
        key: string;
      };
      if (key) return setProvider(kind, key, "this session");
    } catch {
      sessionStorage.removeItem(SESSION_KEY);
    }
  }
  $("provider-status").textContent = providerLabel;
  $("provider-warning").hidden = false;
}

// --- Wallet -----------------------------------------------------------------

function rebuildContract(): void {
  contract =
    provider && wallet
      ? new VestingContract({
          provider,
          network: NETWORK,
          // The raw CIP-30 API is what the builder signs through.
          wallet: wallet.walletInstance,
        })
      : null;
}

function renderWalletList(): void {
  const list = $("wallet-list");
  list.replaceChildren();
  const installed = BrowserWallet.getInstalledWallets();
  if (installed.length === 0) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent =
      "No CIP-30 wallet found in this browser. Install a Cardano wallet " +
      "(e.g. Eternl, Lace, Vespr), switch it to preprod, and reload.";
    list.append(p);
    return;
  }
  for (const w of installed) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    if (w.icon) {
      const img = document.createElement("img");
      img.src = w.icon;
      img.alt = "";
      button.append(img);
    }
    button.append(`Connect ${w.name}`);
    button.addEventListener("click", () => void connectWallet(w.name));
    list.append(button);
  }
}

async function connectWallet(name: string): Promise<void> {
  try {
    log(`Connecting ${name}…`);
    wallet = await BrowserWallet.enable(name);
    const networkId = await wallet.getNetworkId();
    walletAddress = await wallet.getChangeAddress();
    walletPkh = resolvePaymentKeyHash(walletAddress);
    const balance = await wallet.getBalance();
    const lovelace = BigInt(
      balance.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    $("wallet-info").textContent =
      `${name} · ${shorten(walletAddress, 18, 10)} · ` +
      `${formatAda(lovelace)} ADA · network id ${networkId}` +
      (networkId !== NETWORK_ID
        ? " — WARNING: wallet is not on a testnet; switch it to preprod."
        : " (preprod)");
    rebuildContract();
    refreshButtons();
    renderInspected();
    log(`Wallet connected: ${name}.`, "ok");
  } catch (err) {
    log(`Wallet connect failed: ${errorMessage(err)}`, "error");
  }
}

// --- Lock -------------------------------------------------------------------

function beneficiaryPkh(input: string): string {
  const value = input.trim();
  if (isPkhHex(value)) return value.toLowerCase();
  // Otherwise treat it as a bech32 address and take its payment key hash.
  return resolvePaymentKeyHash(value);
}

type SavedLock = { txHash: string; createdAt: number };

function savedLocks(): SavedLock[] {
  try {
    const raw = localStorage.getItem(SAVED_LOCKS_KEY);
    return raw ? (JSON.parse(raw) as SavedLock[]) : [];
  } catch {
    return [];
  }
}

function renderSavedLocks(): void {
  const box = $("saved-locks");
  box.replaceChildren();
  const locks = savedLocks();
  if (locks.length === 0) return;
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = "Locks created in this browser:";
  box.append(p);
  for (const lock of locks) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    button.textContent =
      `${shorten(lock.txHash, 12, 8)} · ` +
      new Date(lock.createdAt).toLocaleString();
    button.addEventListener("click", () => {
      $<HTMLInputElement>("inspect-tx").value = lock.txHash;
      void inspect(lock.txHash);
    });
    box.append(button, document.createTextNode(" "));
  }
}

async function lock(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (!contract || !wallet) return log("Connect a wallet first.", "error");
  const submit = $<HTMLButtonElement>("lock-submit");
  submit.disabled = true;
  try {
    const datum: VestingDatum = {
      beneficiary: {
        kind: "key",
        hash: beneficiaryPkh($<HTMLInputElement>("lock-beneficiary").value),
      },
      locker: { kind: "key", hash: walletPkh },
      vesting: [
        {
          policyId: "",
          assetName: "",
          total: parseAdaToLovelace($<HTMLInputElement>("lock-amount").value),
        },
      ],
      ...scheduleFrom(
        Date.now(),
        durationToMs(
          Number($<HTMLInputElement>("lock-duration").value),
          $<HTMLSelectElement>("lock-duration-unit").value as DurationUnit,
        ),
        durationToMs(
          Number($<HTMLInputElement>("lock-recovery").value),
          $<HTMLSelectElement>("lock-recovery-unit").value as DurationUnit,
        ),
      ),
    };
    log(
      `Building lock: ${formatAda(datum.vesting[0]!.total)} ADA for ` +
        `${shorten(datum.beneficiary.hash)}, vesting until ` +
        `${new Date(datum.endTime).toLocaleString()}, recoverable after ` +
        `${new Date(datum.recoveryTime).toLocaleString()}…`,
    );
    const built = await contract.lockVesting(datum);
    await built.sign();
    await built.submit();
    logTx("Lock", built.txHash);
    const locks = [{ txHash: built.txHash, createdAt: Date.now() }, ...savedLocks()];
    localStorage.setItem(SAVED_LOCKS_KEY, JSON.stringify(locks.slice(0, 20)));
    renderSavedLocks();
    $<HTMLInputElement>("inspect-tx").value = built.txHash;
    log("Inspect the lock tx above once it lands (a few seconds on preprod).");
  } catch (err) {
    log(`Lock failed: ${errorMessage(err)}`, "error");
  } finally {
    refreshButtons();
  }
}

// --- Inspect / claim / cancel ----------------------------------------------

function adaOf(utxo: UTxO): bigint {
  return BigInt(
    utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
  );
}

function datumAdaTotal(datum: VestingDatum): bigint {
  return datum.vesting.find((v) => v.policyId === "")?.total ?? 0n;
}

function roleOf(datum: VestingDatum): string {
  if (!wallet) return "wallet not connected";
  const roles: string[] = [];
  if (datum.beneficiary.kind === "key" && datum.beneficiary.hash === walletPkh)
    roles.push("beneficiary");
  if (datum.locker.kind === "key" && datum.locker.hash === walletPkh)
    roles.push("locker");
  return roles.length ? `you are the ${roles.join(" and ")}` : "you are neither party";
}

async function inspect(txHash: string): Promise<void> {
  if (!provider) return log("No provider key configured.", "error");
  const hash = txHash.trim().toLowerCase();
  if (!isTxHash(hash)) return log("Enter a 64-hex transaction hash.", "error");
  try {
    log(`Fetching tx ${shorten(hash, 12, 8)}…`);
    const utxos = await provider.fetchUTxOs(hash);
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    if (!utxo) {
      inspected = null;
      renderInspected();
      return log(
        "No vesting UTxO (output with an inline datum) in that tx. " +
          "If you just locked, wait a few seconds and retry.",
        "error",
      );
    }
    inspected = {
      txHash: hash,
      utxo,
      datum: decodeVestingDatum(utxo.output.plutusData!),
    };
    renderInspected();
    log("Vesting instance loaded.", "ok");
  } catch (err) {
    log(`Inspect failed: ${errorMessage(err)}`, "error");
  }
}

function renderInspected(): void {
  const box = $("inspect-result");
  box.replaceChildren();
  refreshButtons();
  if (!inspected) return;
  const { datum, utxo } = inspected;
  const now = Date.now();
  const total = datumAdaTotal(datum);
  const locked = adaOf(utxo);
  const remainder =
    requiredRemainder(datum, now).find((v) => v.policyId === "")?.total ?? 0n;
  const claimable = locked > remainder ? locked - remainder : 0n;
  const vested = vestedQuantity(total, datum.startTime, datum.endTime, now);
  const pct =
    total > 0n ? Math.min(100, Number((vested * 100n) / total)) : 100;

  const progress = document.createElement("div");
  progress.className = "progress";
  const bar = document.createElement("div");
  bar.style.width = `${pct}%`;
  progress.append(bar);
  box.append(progress);

  const rows: [string, string][] = [
    ["Beneficiary", `${datum.beneficiary.kind} ${datum.beneficiary.hash}`],
    ["Locker", `${datum.locker.kind} ${datum.locker.hash}`],
    ["Your role", roleOf(datum)],
    [
      "Bundle",
      datum.vesting
        .map((v) =>
          v.policyId === ""
            ? `${formatAda(v.total)} ADA`
            : `${v.total} of ${shorten(v.policyId)}.${v.assetName}`,
        )
        .join(", "),
    ],
    ["Still locked", `${formatAda(locked)} ADA`],
    ["Vested so far", `${formatAda(vested)} ADA (${pct}%)`],
    ["Claimable now", `${formatAda(claimable)} ADA`],
    ["Must remain locked", `${formatAda(remainder)} ADA`],
    ["Vesting window", `${new Date(datum.startTime).toLocaleString()} → ${new Date(datum.endTime).toLocaleString()}`],
    ["Recovery opens", new Date(datum.recoveryTime).toLocaleString()],
  ];
  const table = document.createElement("table");
  for (const [k, v] of rows) {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.textContent = k;
    const td = document.createElement("td");
    td.textContent = v;
    tr.append(th, td);
    table.append(tr);
  }
  box.append(table);
}

async function claimOrCancel(action: "claim" | "cancel"): Promise<void> {
  if (!contract || !inspected)
    return log("Connect a wallet and inspect a lock first.", "error");
  try {
    // Re-fetch so a stale UTxO (already claimed/cancelled) fails here with a
    // clear message instead of on-chain.
    await inspect(inspected.txHash);
    if (!inspected) return;
    const { utxo, datum } = inspected;
    if (action === "cancel" && Date.now() <= datum.recoveryTime) {
      return log(
        `Too early to recover: recovery opens ` +
          `${new Date(datum.recoveryTime).toLocaleString()}. Nothing submitted.`,
        "error",
      );
    }
    log(`Building ${action}…`);
    const built =
      action === "claim"
        ? await contract.claimVesting(utxo, datum)
        : await contract.cancelVesting(utxo, datum);
    await built.sign();
    await built.submit();
    logTx(action === "claim" ? "Claim" : "Recovery", built.txHash);
    if (action === "claim") {
      $<HTMLInputElement>("inspect-tx").value = built.txHash;
      log(
        "If a remainder stayed locked, inspect the claim tx to see the " +
          "continuing instance.",
      );
    }
    inspected = null;
    renderInspected();
  } catch (err) {
    log(`${action} failed: ${errorMessage(err)}`, "error");
  } finally {
    refreshButtons();
  }
}

// --- Wiring -----------------------------------------------------------------

function refreshButtons(): void {
  $<HTMLButtonElement>("lock-submit").disabled = !(provider && wallet);
  $<HTMLButtonElement>("inspect-submit").disabled = !provider;
  const datum = inspected?.datum;
  const now = Date.now();
  const isBeneficiary =
    !!datum && datum.beneficiary.kind === "key" && datum.beneficiary.hash === walletPkh;
  const isLocker =
    !!datum && datum.locker.kind === "key" && datum.locker.hash === walletPkh;
  $<HTMLButtonElement>("claim-submit").disabled = !(
    contract && inspected && isBeneficiary
  );
  $<HTMLButtonElement>("cancel-submit").disabled = !(
    contract &&
    inspected &&
    isLocker &&
    datum &&
    now > datum.recoveryTime
  );
}

function init(): void {
  $("script-address").textContent = shorten(vestingScriptAddress(NETWORK_ID), 20, 8);
  $("script-address").title = vestingScriptAddress(NETWORK_ID);
  $("script-hash").textContent = shorten(VESTING_SCRIPT_HASH, 12, 8);
  $("script-hash").title = VESTING_SCRIPT_HASH;

  initProvider();
  renderWalletList();
  renderSavedLocks();
  refreshButtons();

  $<HTMLFormElement>("runtime-key-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const kind = $<HTMLSelectElement>("runtime-key-kind").value as ProviderKind;
    const key = $<HTMLInputElement>("runtime-key").value.trim();
    if (!key) return log("Paste a provider key first.", "error");
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ kind, key }));
    setProvider(kind, key, "this session");
    log("Provider key set for this browser session.", "ok");
  });

  $<HTMLFormElement>("lock-form").addEventListener("submit", (e) => void lock(e));
  $<HTMLFormElement>("inspect-form").addEventListener("submit", (e) => {
    e.preventDefault();
    void inspect($<HTMLInputElement>("inspect-tx").value);
  });
  $<HTMLButtonElement>("claim-submit").addEventListener(
    "click",
    () => void claimOrCancel("claim"),
  );
  $<HTMLButtonElement>("cancel-submit").addEventListener(
    "click",
    () => void claimOrCancel("cancel"),
  );

  // Keep claimable amounts and the cancel gate honest as time passes.
  setInterval(() => {
    if (inspected) renderInspected();
  }, 15_000);
}

init();
