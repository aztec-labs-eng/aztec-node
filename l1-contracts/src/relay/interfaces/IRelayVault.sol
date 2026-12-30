// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OutboxWitness, RelayRequest} from "@aztec-node/relay/RelayTypes.sol";

enum RelayTipKind {
  Relay,
  Latency
}

/**
 * @notice A request to settle, with the location of the message by which the ledger authorized its payment
 */
struct Settlement {
  RelayRequest request;
  OutboxWitness paymentWitness;
}

/**
 * @title IRelayVault
 * @author Aztec Labs
 * @notice Holds the funds of relay requests, settles them, returns to L2 what they did not use, and pays withdrawals
 */
interface IRelayVault {
  /**
   * @notice Emitted for each message that credits an app on L2
   * @param app - The L2 contract to credit
   * @param depositor - The account that paid for the credit, or zero for a push of pending credits
   * @param messageHash - The hash of the Inbox message
   * @param amount - The amount credited
   * @param messageIndex - The index of the message in the Inbox
   */
  event CreditSent(
    bytes32 indexed app, address indexed depositor, bytes32 indexed messageHash, uint128 amount, uint256 messageIndex
  );

  /**
   * @notice Emitted once per settled request
   * @param requestId - The ID of the request
   * @param app - The L2 contract that paid for the request
   * @param payee - The account paid for the execution, or zero if the request was not executed
   * @param gasPayment - The gas reimbursement
   * @param netRelayTip - The relay tip after protocol fees
   * @param sponsorCredit - The unused funds that this request adds to the pending credits of the app
   */
  event RequestSettled(
    bytes32 indexed requestId,
    bytes32 indexed app,
    address indexed payee,
    uint96 gasPayment,
    uint80 netRelayTip,
    uint128 sponsorCredit
  );

  /**
   * @notice Emitted for each earned latency tip, even if protocol fees take all of it
   * @param requestId - The ID of the request
   * @param prover - The first prover to cover the request
   * @param netTip - The latency tip after protocol fees
   */
  event LatencyTipAccrued(bytes32 indexed requestId, address indexed prover, uint80 netTip);

  /**
   * @notice Emitted for each protocol fee above zero
   * @dev The fee and the net tip of the same kind add up to the tip that was earned
   * @param requestId - The ID of the request
   * @param kind - The tip that the fee was taken from
   * @param recipient - The account that can collect the fee
   * @param amount - The fee
   */
  event ProtocolFeeAccrued(
    bytes32 indexed requestId, RelayTipKind indexed kind, address indexed recipient, uint80 amount
  );

  event Collected(address indexed beneficiary, uint256 amount);

  /**
   * @notice Emitted once per withdrawal, when it is paid
   * @param withdrawalId - The ID of the withdrawal
   * @param app - The L2 contract that requested it
   * @param recipient - The account paid
   * @param amount - The amount paid
   */
  event WithdrawalFinalized(
    bytes32 indexed withdrawalId, bytes32 indexed app, address indexed recipient, uint128 amount
  );
  event ExecutionAuthorityRegistered(uint16 indexed id, address indexed executor);
  event FeePolicyScheduled(uint40 indexed effectiveAt, uint16 bps, address indexed recipient);

  /**
   * @notice Emitted when proven checkpoints are observed for the first time
   * @param epoch - The epoch of the checkpoints
   * @param firstNewCheckpoint - The number of the first checkpoint that had not been observed
   * @param lastNewCheckpoint - The number of the last one, inclusive
   * @param observedAt - The time of the observation
   */
  event ProofObserved(uint256 indexed epoch, uint256 firstNewCheckpoint, uint256 lastNewCheckpoint, uint40 observedAt);

  /**
   * @notice Takes AZTEC from the caller and credits it to an app on L2
   * @dev The caller has to approve the amount first, and gets no right over it: from then on it belongs to the app. The
   * app can use it once somebody delivers the credit to the ledger.
   * @param _app - The L2 contract to credit
   * @param _amount - The amount to deposit, above zero and below 2^128
   */
  function deposit(bytes32 _app, uint256 _amount) external;

  /**
   * @notice Sends the pending credits of an app back to L2
   * @dev Anyone can call it. Reverts if there are none. A message carries less than 2^128, and what does not fit stays
   * pending.
   * @param _app - The L2 contract to credit
   */
  function pushCredits(bytes32 _app) external;

  /**
   * @notice Pays for the outcome of requests, and keeps what they did not use as pending credits of their apps
   * @dev Anyone can call it. Reverts, with no effect, if any of the requests was already settled or its outcome is not
   * known yet. Its outcome has two parts. Neither changes what the other one pays, but both have to be known:
   * - The execution, if the request has a payload. If the executor has a receipt, its payee gets the gas payment and
   *   the relay tip, even after the deadline. If not, or if no executor has that ID, they return to the app, but only
   *   after the deadline.
   * - The proof, if there is a latency tip. If it was observed by the latency deadline, its first prover can collect
   *   the tip. If not, the settlement observes it now if it still can, which takes more gas. The tip returns to the app
   *   if the deadline passed, or if the proven tip of the rollup went on to a later epoch and nobody had recorded any
   *   proof of the epoch of the request. It also returns if the prover is zero or this contract.
   * So a proof never delays the payment of the execution, and a prover loses a tip that nobody records in time.
   * Tips pay the protocol fee that is effective at their own deadline. The gas payment and what returns do not.
   * Consecutive payments to the same payee are a single transfer, so it is cheaper to sort the requests by payee.
   * @param _items - The requests to settle, of any app and payee
   */
  function settle(Settlement[] calldata _items) external;

  /**
   * @notice Transfers to a beneficiary all that it has accrued. Does nothing if that is zero.
   * @dev Anyone can call it, for any beneficiary
   * @param _beneficiary - The account to pay
   */
  function collect(address _beneficiary) external;

  /**
   * @notice Pays a withdrawal that an app requested on L2
   * @dev Anyone can call it once the epoch of the withdrawal is proven, directly or through an executor. It has no
   * deadline and no fee. It pays the whole amount to the recipient that the app chose, and nobody can change them.
   * Reverts, with no effect, if there is not exactly one witness, if the epoch is not proven yet, if any value is not
   * the one that the app chose, if the withdrawal was already paid, or if the transfer fails.
   * @param _app - The L2 contract that requested the withdrawal
   * @param _salt - The salt of the withdrawal
   * @param _amount - The amount to withdraw
   * @param _recipient - The account to pay
   * @param _witnesses - The location of the message that authorizes the withdrawal, as the only item of a list
   */
  function finalizeWithdrawal(
    bytes32 _app,
    bytes32 _salt,
    uint128 _amount,
    address _recipient,
    OutboxWitness[] calldata _witnesses
  ) external;

  /**
   * @notice Records that the latest proven checkpoint, and the ones before it in its epoch, are proven by now
   * @dev Anyone can call it, and earns nothing for it. The tips for a proof go to its prover, but only if the proof was
   * recorded by their deadline. It only records the epoch of the latest proven checkpoint. Once the proven chain moves
   * on to another epoch, only `settle` can add to the record of the one before, and only if it has one already. Calls
   * that have nothing to add do nothing.
   */
  function recordProvenCheckpoint() external;

  /**
   * @notice Does the same as the version without arguments, for less gas if the count is right
   * @dev Call it right after submitting a proof, in the same transaction. A wrong count only makes the call cost more,
   * and never changes its result. Forward at least 350,000 gas. That is always enough, and with less the call may
   * ignore the count.
   * @param _checkpointCount - The number of checkpoints that the proof covers: its end minus its start plus one. It is
   * not the number of checkpoints that the proof added. For a proof of 101 to 108 it is 8, even if 101 to 104 were
   * already proven.
   */
  function recordProvenCheckpoint(uint8 _checkpointCount) external;

  /**
   * @notice Binds an executor to an ID for good. Only for governance.
   * @dev It takes effect at once, also for the requests that already name the ID and are not settled yet, and for the
   * receipts that the executor already has.
   * The checks of this function only catch mistakes, since a contract can answer them with anything. A bad executor can
   * make up receipts, which take up to the gas budget and the relay tip of each request that names its ID. It can also
   * block the settlement of those requests forever. So governance has to review the deployed code first:
   * - It can never change. It is not a proxy, and not an account that delegates to other code.
   * - It only stores a receipt for a request that it executed, once, by its deadline, and with a correct payment.
   * - The payee of a receipt is never zero or the vault, since the request could not be settled.
   * - Receipts remain available and unchanged until settlement. Atomic execution may clear them afterwards.
   * - `getReceipt` never fails, always has a low cost, and returns zeros without a receipt.
   * @param _id - An ID that is not in use
   * @param _executor - The contract to read the receipts of the ID from
   */
  function registerExecutionAuthority(uint16 _id, address _executor) external;

  /**
   * @notice Appends an entry to the schedule of protocol fees. Only for governance.
   * @dev Entries cannot be changed or removed, and each one has to be later than the ones before. So an entry that is
   * far in the future blocks any change until then.
   * @param _effectiveAt - The first deadline that the entry applies to, more than 7 days from now
   * @param _bps - The share of each earned tip, in basis points, up to 10,000
   * @param _recipient - The account that can collect the fees. Never zero or the vault, not even if the share is zero.
   */
  function scheduleFeePolicy(uint40 _effectiveAt, uint16 _bps, address _recipient) external;

  /**
   * @notice Returns the AZTEC that `pushCredits` can send to the balance of an app on L2
   * @param _app - The app to look up
   * @return The actual amount, which can all be sent
   */
  function pendingCredits(bytes32 _app) external view returns (uint256);

  /**
   * @notice Returns the AZTEC that `collect` pays to an account
   * @param _beneficiary - The account to look up
   * @return The actual amount, which can all be collected
   */
  function claimable(address _beneficiary) external view returns (uint256);

  /**
   * @notice Returns the executor bound to an ID
   * @param _id - The ID to look up
   * @return The executor, or zero if there is none
   */
  function getExecutionAuthority(uint16 _id) external view returns (address);

  /**
   * @notice Returns the protocol fee of a tip
   * @param _deadline - The deadline of the tip
   * @return effectiveAt - The first deadline that the fee applies to. All values are zero before the first entry.
   * @return bps - The share of the tip, in basis points
   * @return recipient - The account that can collect the fee
   */
  function getFeePolicy(uint40 _deadline) external view returns (uint40 effectiveAt, uint16 bps, address recipient);

  /**
   * @notice Returns when a checkpoint was first observed to be proven
   * @dev Reverts if the index is not below 32
   * @param _epoch - The epoch of the checkpoint
   * @param _index - The position of the checkpoint in the epoch, from zero
   * @return checkpointNumber - The number of the checkpoint, or zero if it was not observed
   * @return observedAt - The time of the observation, or zero if it was not observed
   */
  function getProofObservation(uint256 _epoch, uint256 _index)
    external
    view
    returns (uint256 checkpointNumber, uint40 observedAt);

  // solhint-disable func-name-mixedcase
  function ROLLUP() external view returns (address);
  function VERSION() external view returns (uint256);
  function LEDGER() external view returns (bytes32);
  function INBOX() external view returns (address);
  function OUTBOX() external view returns (address);
  function AZTEC() external view returns (address);
  function GOVERNANCE() external view returns (address);
  // solhint-enable func-name-mixedcase
}
