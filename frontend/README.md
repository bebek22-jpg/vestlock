# VestLock frontend

Browser UI for VestLock linear vesting on **Cardano preprod**: connect a
CIP-30 wallet, lock ADA for a beneficiary, inspect a vesting instance by its
lock transaction hash, claim the vested portion (beneficiary), and recover
the unclaimed remainder after the recovery time (locker).

Transaction building reuses the off-chain component's `VestingContract`
(ContractsLibrary MeshJS builders) — this component only adds the wallet
connection, forms, and schedule display.

## Run it (one command, from the repo root)

```bash
cp frontend/.env.example frontend/.env.local   # set DEMETER_API_KEY or BLOCKFROST_API_KEY
just frontend                                  # builds off-chain if needed, serves http://localhost:5173
```

The provider key is yours: a [Demeter](https://demeter.run) API key for
preprod, or a [Blockfrost](https://blockfrost.io) preprod project id.
`.env.local` is gitignored — never commit a real key. Without a key the page
still loads and explains what is missing (you can also paste a key into the
page for that browser session only).

You also need a CIP-30 wallet (Eternl, Lace, Vespr, …) switched to **preprod**
with some test ADA — get it from the
[Cardano preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/).

## Try the full round-trip

1. Connect your wallet (preprod).
2. Lock 5 ADA to your own address with a 10-minute duration and 10-minute
   recovery delay (the defaults — short enough to demo, and locking to
   yourself makes you both beneficiary and locker).
3. Inspect the lock transaction hash: watch the vested amount grow.
4. Claim partway through; inspect the claim tx to see the remainder still
   locked under the same datum.
5. After the recovery time, recover whatever is left.

## Component commands

```bash
just -f frontend/Justfile build   # typecheck + production bundle
just -f frontend/Justfile test    # unit tests (pure helpers, no chain)
just -f frontend/Justfile dev     # dev server only
just -f frontend/Justfile clean
```
