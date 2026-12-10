# VestLock — linear vesting protocol

> Trust-minimized linear vesting for teams launching tokens on Cardano.
> A locker locks an ADA / native-token bundle for one beneficiary; it releases
> linearly from `start_time` to `end_time`, and whatever is left unclaimed can
> be recovered by the locker only after `recovery_time`. The locker can never
> claw back unvested funds; unclaimed funds are never stranded.

## Overview

A **locker** creates a vesting instance — a UTxO at the `linear_vesting`
script address carrying an inline `VestingDatum` and the asset bundle. The
**beneficiary** claims whatever has vested so far, at any time; before
`end_time` a claim must leave the unvested remainder locked under the same
datum (a continuing output). At or after `end_time` the whole bundle may be
taken. After `recovery_time` (strictly), the **locker** may cancel the
instance and recover whatever the beneficiary left unclaimed.

The on-chain validator is the official ContractsLibrary linear-vesting
validator (thin wrapper in `on-chain/validators/linear_vesting.ak` over
`contracts_library/vesting/linear.ak` v0.2.0). The lock itself is **not**
validated on-chain — the off-chain builders enforce a well-formed lock.

## Actors

| Actor       | Role                                                                 |
|-------------|----------------------------------------------------------------------|
| Locker      | Locks the bundle; may `Cancel` after `recovery_time`.               |
| Beneficiary | May `Claim` the vested portion from `start_time` onward.            |

Both roles are pluggable `Credential`s (key / multisig / DAO / script). A key
credential authorizes by signing; a script credential authorizes via the
withdraw-0 pattern (invoked as a zero-ada reward withdrawal in the same tx).

## Assets

- **Vesting bundle**: any list of assets, each with its original `total`.
  Ada is `("", "")`. Each asset follows the same linear schedule.
- **Min-UTxO ada**: always allowed in the lock output even when ada is not
  listed, but it is unprotected — include expected ada in the datum when it
  should follow the schedule.

## Validators

### `linear_vesting` (spend validator, no parameters)

Script hash (Plutus V3, Aiken v1.1.24):
`22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1`
— byte-identical to the ContractsLibrary pinned validator.

Datum: `VestingDatum` (inline only — a datum-hash input can never be claimed):

| Field          | Type                  | Meaning                                          |
|----------------|-----------------------|--------------------------------------------------|
| beneficiary    | `Credential`          | Who may `Claim`.                                 |
| locker         | `Credential`          | Who may `Cancel` after `recovery_time`.          |
| vesting        | `List<VestedAsset>`   | `(policy, name, total)` per asset, strictly ascending by `(policy, name)`, totals ≥ 0. |
| start_time     | `Int` (POSIX ms)      | Vesting starts.                                  |
| end_time       | `Int` (POSIX ms)      | Vesting completes; `> start_time`.               |
| recovery_time  | `Int` (POSIX ms)      | Locker recovery opens; `> end_time`.             |

Redeemer: `VestingRedeemer = Claim | Cancel`.

**Claim** (beneficiary):
- Beneficiary credential must be satisfied.
- Schedule must satisfy `start_time < end_time`; bundle must be well-formed.
- `now` is the finite lower bound of the validity range; a non-zero claim
  requires `now >= start_time`.
- Vested quantity per asset: `vested = floor(total * (now - start) / (end - start))`
  (0 at/before start, `total` at/after end).
- Before `end_time`: for each spent instance, a continuing output at the same
  script address with the same datum must hold at least `total - vested` of
  every listed asset — one continuation per instance (no merging).
- At/after `end_time`: no continuation required; the whole bundle is released.
- Continuations carry only ada + listed assets, no reference script.

**Cancel** (locker):
- Locker credential must be satisfied.
- Schedule must satisfy `start_time < end_time < recovery_time`.
- Validity range must lie entirely after `recovery_time` (lower bound
  strictly greater — a bound exactly at `recovery_time` is rejected).
- No continuation required; the locker takes everything remaining, including
  vested-but-unclaimed funds.

## Transactions

| Tx     | Inputs | Outputs | Notes |
|--------|--------|---------|-------|
| Lock   | Locker funds | Vesting UTxO (inline datum, bundle + min-ada) | Off-chain only; builder enforces schedule, bundle order, full coverage of every `total`, no unprotected surplus (unless opted in). |
| Claim  | Vesting UTxO (+ beneficiary inputs) | Continuation (if before end) + beneficiary change | Validity lower bound = current slot start. |
| Cancel | Vesting UTxO (+ locker inputs) | Locker change | Validity lower bound strictly after `recovery_time`. |

## Invariants

1. **No clawback**: the locker cannot touch any funds before `recovery_time`.
2. **No over-release**: at any time at most the vested portion leaves the
   script; the remainder stays locked under the identical datum.
3. **No merge**: identical instances keep one continuation each, so instances
   cannot be collapsed to free another instance's remainder.
4. **No stranding**: after `recovery_time` the locker can always recover the
   remainder (even a malformed bundle, as long as the schedule is valid).
5. **Datum immutability**: every continuation reproduces the datum verbatim.
6. **Time is the validity lower bound**: `now` comes from the tx validity
   range, never from a datum or an oracle.
