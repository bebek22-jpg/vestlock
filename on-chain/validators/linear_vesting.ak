//// VestLock — linear vesting spend validator.
////
//// Thin wrapper over the official ContractsLibrary linear-vesting predicates
//// (`contracts_library/vesting/linear.ak`, v0.2.0): it dispatches on the
//// redeemer and delegates all validation to the library. Consumers may use
//// this script as-is; the off-chain builders in `@contracts-library/meshjs`
//// target this exact compiled script (same source, same compiler v1.1.24).
////
//// Lifecycle: lock (off-chain, not validated on-chain) → claim (beneficiary,
//// partial before end_time with a same-datum continuation, full at/after
//// end_time) → cancel (locker, strictly after recovery_time).
//// See `spec/vesting.md` for the statement of intent.

use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/vesting/linear
use contracts_library/vesting/types.{
  Cancel, Claim, VestedAsset, VestingDatum, VestingRedeemer,
}

validator linear_vesting {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(vesting_datum) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        linear.validate_claim(vesting_datum, own_input.output, self)
      }
      Cancel -> linear.validate_cancel(vesting_datum, self)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------
// Spend-handler tests: the library's own test suite covers the predicates
// (validate_claim / validate_cancel / vested_quantity); these tests cover
// THIS validator's dispatch — datum handling, own-input lookup, redeemer
// routing — end to end through `linear_vesting.spend`.

const own_script = #"99999999999999999999999999999999999999999999999999999999"

const beneficiary_key =
  #"11111111111111111111111111111111111111111111111111111111"

const locker_key = #"44444444444444444444444444444444444444444444444444444444"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

// Single-asset (ada) schedule: 100 lovelace over [1000, 2000], recovery 3000.
fn datum() -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_key),
    locker: VerificationKey(locker_key),
    vesting: [VestedAsset { policy: "", name: "", total: 100 }],
    start_time: 1000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn input_with(d: VestingDatum, value: Assets, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: tx_id,
      output_index: index,
    },
    output: Output {
      address: from_script(own_script),
      value,
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn output_with(d: VestingDatum, value: Assets) -> Output {
  Output {
    address: from_script(own_script),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn tx_with(
  now: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.after(now),
    extra_signatories: signatories,
  }
}

fn own_ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

test success_partial_claim_keeps_remainder() {
  // At 1500 half of 100 lovelace has vested; the continuation keeps 50.
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(d, assets.from_lovelace(50))],
    [beneficiary_key],
  )
  linear_vesting.spend(Some(d), Claim, own_ref(0), tx)
}

test success_full_claim_at_end_needs_no_continuation() {
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(2000, [input], [], [beneficiary_key])
  linear_vesting.spend(Some(d), Claim, own_ref(0), tx)
}

test success_claim_at_start_keeps_everything() {
  // At start_time nothing has vested, so the full 100 must stay locked.
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(
    1000,
    [input],
    [output_with(d, assets.from_lovelace(100))],
    [beneficiary_key],
  )
  linear_vesting.spend(Some(d), Claim, own_ref(0), tx)
}

test fail_partial_claim_with_short_continuation() fail {
  // At 1500 the continuation must hold 50; 40 is an over-claim.
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(d, assets.from_lovelace(40))],
    [beneficiary_key],
  )
  linear_vesting.spend(Some(d), Claim, own_ref(0), tx)
}

test fail_partial_claim_without_continuation() fail {
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(1500, [input], [], [beneficiary_key])
  linear_vesting.spend(Some(d), Claim, own_ref(0), tx)
}

test fail_claim_by_non_beneficiary() fail {
  // Only the beneficiary credential satisfies a Claim; the locker cannot.
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(2000, [input], [], [locker_key])
  linear_vesting.spend(Some(d), Claim, own_ref(0), tx)
}

test fail_claim_with_no_datum() fail {
  // A datum-hash (or missing) input decodes to None and can never be claimed.
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(2000, [input], [], [beneficiary_key])
  linear_vesting.spend(None, Claim, own_ref(0), tx)
}

test fail_claim_with_unknown_input_ref() fail {
  // The spent input must be found in the transaction by its output reference.
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(2000, [input], [], [beneficiary_key])
  linear_vesting.spend(Some(d), Claim, own_ref(1), tx)
}

test success_cancel_after_recovery() {
  // Strictly after recovery_time the locker recovers the remainder.
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(3001, [input], [], [locker_key])
  linear_vesting.spend(Some(d), Cancel, own_ref(0), tx)
}

test fail_cancel_at_recovery_time() fail {
  // Cancel requires the validity lower bound STRICTLY after recovery_time.
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(3000, [input], [], [locker_key])
  linear_vesting.spend(Some(d), Cancel, own_ref(0), tx)
}

test fail_cancel_by_non_locker() fail {
  // Only the locker credential satisfies a Cancel; the beneficiary cannot.
  let d = datum()
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(3001, [input], [], [beneficiary_key])
  linear_vesting.spend(Some(d), Cancel, own_ref(0), tx)
}

test fail_cancel_with_malformed_schedule() fail {
  // recovery_time must be strictly after end_time, or Cancel is impossible.
  let d = VestingDatum { ..datum(), recovery_time: 1500 }
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(1501, [input], [], [locker_key])
  linear_vesting.spend(Some(d), Cancel, own_ref(0), tx)
}
