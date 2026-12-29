// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayProofForwarder} from "@aztec-node/relay/interfaces/IRelayProofForwarder.sol";
import {IRelayVault} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {GuardedExit, ISubmissionGuard, SubmissionPlan} from "@aztec-node/relay/interfaces/ISubmissionGuard.sol";
import {SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";

/**
 * @title SubmissionGuard
 * @author Aztec Labs
 * @notice Makes a proof and the executions that pay for it depend on each other, in one ordered bundle
 * @dev It has no owner, no funds and no permissions, and must never get any. It only remembers the last plan of each
 * publisher. The publisher sends both transactions itself and has no code, so nothing can call back in its name.
 */
contract SubmissionGuard is ISubmissionGuard {
  uint256 private constant MAX_EXITS = 8;
  uint256 private constant BLOCK_NUMBER_BITS = 64;

  /// @inheritdoc ISubmissionGuard
  address public immutable override(ISubmissionGuard) FORWARDER;
  /// @inheritdoc ISubmissionGuard
  address public immutable override(ISubmissionGuard) ROLLUP;
  /// @inheritdoc ISubmissionGuard
  address public immutable override(ISubmissionGuard) VAULT;
  /// @inheritdoc ISubmissionGuard
  address public immutable override(ISubmissionGuard) EXECUTOR;

  /// @dev The number of the block in the lowest 64 bits, and 192 bits of the hash of the plan above them
  mapping(address publisher => uint256 plan) private lastPlans;

  error SubmissionGuard__NotPublisher(address caller, address publisher);
  error SubmissionGuard__PublisherHasCode(address publisher);
  error SubmissionGuard__WrongBlock(uint256 targetBlock);
  error SubmissionGuard__WrongParent(bytes32 parentHash);
  error SubmissionGuard__TipsExpired(uint40 tipDeadline);
  error SubmissionGuard__PriceTooLow(uint256 ethPerFeeAsset, uint256 minimum);
  error SubmissionGuard__InvalidPayee(address payee);
  error SubmissionGuard__InvalidProver(address prover);
  error SubmissionGuard__InvalidExits();
  error SubmissionGuard__InvalidNeeded(uint256 needed, uint256 total);
  error SubmissionGuard__PlanInSameBlock();
  error SubmissionGuard__WrongProven(uint256 proven, uint256 expected);
  error SubmissionGuard__NothingNew(uint256 end, uint256 provenBefore);
  error SubmissionGuard__AlreadyExecuted(bytes32 requestId);
  error SubmissionGuard__WrongProof(bytes32 proofCallHash);
  error SubmissionGuard__NotFirstProver(address firstProver);
  error SubmissionGuard__NotObserved();
  error SubmissionGuard__NoProof();
  error SubmissionGuard__Underpaid(bytes32 requestId, uint256 gasPayment, uint256 minimum);
  error SubmissionGuard__NotEnough(uint256 income, uint256 needed);

  /// @param _forwarder - The forwarder for the proofs. The vault, the rollup and the executor come from it.
  constructor(IRelayProofForwarder _forwarder) {
    address vault = _forwarder.VAULT();
    FORWARDER = address(_forwarder);
    ROLLUP = _forwarder.ROLLUP();
    VAULT = vault;
    EXECUTOR = IRelayVault(vault).getExecutionAuthority(0);
  }

  /// @inheritdoc ISubmissionGuard
  function submitProof(SubmissionPlan calldata _plan, SubmitEpochRootProofArgs calldata _args)
    external
    override(ISubmissionGuard)
  {
    assertPublisherAndBlock(_plan);
    require(blockhash(block.number - 1) == _plan.parentHash, SubmissionGuard__WrongParent(_plan.parentHash));
    require(
      _plan.tipDeadline == 0 || block.timestamp <= _plan.tipDeadline, SubmissionGuard__TipsExpired(_plan.tipDeadline)
    );
    assertPrice(_plan);
    require(canBePaid(_plan.payee), SubmissionGuard__InvalidPayee(_plan.payee));
    // The vault returns to the app the latency tips of a prover that it cannot pay.
    address prover = _args.args.proverId;
    require(_plan.tipDeadline == 0 || canBePaid(prover), SubmissionGuard__InvalidProver(prover));
    assertExits(_plan);

    // A second plan would take the place of the first one, whose `assertTips` would then fail.
    // forge-lint: disable-next-line(unsafe-typecast)
    require(uint64(lastPlans[msg.sender]) != block.number, SubmissionGuard__PlanInSameBlock());
    lastPlans[msg.sender] = pack(_plan);

    assertProven(_plan.provenBefore);
    require(_args.end > _plan.provenBefore, SubmissionGuard__NothingNew(_args.end, _plan.provenBefore));
    submit(_plan, _args);
    assertFirstProof(_plan, _args);
  }

  /// @inheritdoc ISubmissionGuard
  function assertTips(SubmissionPlan calldata _plan) external view override(ISubmissionGuard) {
    assertPublisherAndBlock(_plan);
    require(lastPlans[msg.sender] == pack(_plan), SubmissionGuard__NoProof());
    assertPrice(_plan);

    uint256 income = 0;
    for (uint256 i = 0; i < _plan.exits.length; i++) {
      GuardedExit calldata exit = _plan.exits[i];
      (address payee, uint256 gasPayment) = IRelayExecutor(EXECUTOR).getReceipt(exit.requestId);
      if (payee != _plan.payee) continue;
      // What the others add up to must not hide an execution that lost money.
      require(
        gasPayment >= exit.minGasPayment, SubmissionGuard__Underpaid(exit.requestId, gasPayment, exit.minGasPayment)
      );
      income += exit.weight;
    }
    require(income >= _plan.needed, SubmissionGuard__NotEnough(income, _plan.needed));
  }

  /// @dev Submits the proof if it is the one of the plan, and fails with the same error as the forwarder
  function submit(SubmissionPlan calldata _plan, SubmitEpochRootProofArgs calldata _args) private {
    bytes memory data =
      abi.encodeCall(IRelayProofForwarder.submitEpochRootProofGuarded, (_args, _args.end - _plan.provenBefore));
    require(keccak256(data) == _plan.proofCallHash, SubmissionGuard__WrongProof(_plan.proofCallHash));
    // The forwarder is trusted not to return huge data.
    // solhint-disable-next-line avoid-low-level-calls
    (bool success, bytes memory reason) = FORWARDER.call(data);
    if (!success) {
      assembly {
        revert(add(reason, 32), mload(reason))
      }
    }
  }

  function assertPublisherAndBlock(SubmissionPlan calldata _plan) private view {
    require(msg.sender == _plan.publisher, SubmissionGuard__NotPublisher(msg.sender, _plan.publisher));
    // An account that delegates to a contract has code too.
    require(msg.sender.code.length == 0, SubmissionGuard__PublisherHasCode(msg.sender));
    require(block.number == _plan.targetBlock, SubmissionGuard__WrongBlock(_plan.targetBlock));
  }

  /// @dev A proposal in the same block can change the price, before or after the proof
  function assertPrice(SubmissionPlan calldata _plan) private view {
    uint256 price = IAztecRollup(ROLLUP).getEthPerFeeAsset();
    require(price >= _plan.minEthPerFeeAsset, SubmissionGuard__PriceTooLow(price, _plan.minEthPerFeeAsset));
  }

  function assertProven(uint256 _expected) private view {
    uint256 proven = IAztecRollup(ROLLUP).getProvenCheckpointNumber();
    require(proven == _expected, SubmissionGuard__WrongProven(proven, _expected));
  }

  /// @dev Fails unless the executions can add up to what the plan needs, and none of them was made before the proof
  function assertExits(SubmissionPlan calldata _plan) private view {
    require(_plan.exits.length <= MAX_EXITS, SubmissionGuard__InvalidExits());
    uint256 total = 0;
    bytes32 previous = 0;
    for (uint256 i = 0; i < _plan.exits.length; i++) {
      bytes32 requestId = _plan.exits[i].requestId;
      require(requestId > previous, SubmissionGuard__InvalidExits());
      (address payee,) = IRelayExecutor(EXECUTOR).getReceipt(requestId);
      require(payee == address(0), SubmissionGuard__AlreadyExecuted(requestId));
      total += _plan.exits[i].weight;
      previous = requestId;
    }
    require(_plan.needed > 0 && _plan.needed <= total, SubmissionGuard__InvalidNeeded(_plan.needed, total));
  }

  /// @dev Fails unless the proof that was just submitted earns what it can for all the new checkpoints
  function assertFirstProof(SubmissionPlan calldata _plan, SubmitEpochRootProofArgs calldata _args) private view {
    assertProven(_args.end);
    // The rollup only stores the prover of the last checkpoint of each proof, and takes the next one that it has for
    // the others. So the first new checkpoint has the prover of all of them.
    uint256 first = _plan.provenBefore + 1;
    address firstProver = IAztecRollup(ROLLUP).getFirstProvenBy(first);
    require(firstProver == _args.args.proverId, SubmissionGuard__NotFirstProver(firstProver));

    if (_plan.tipDeadline != 0) {
      // The times of the vault never decrease along an epoch, so all the checkpoints between these two have it too.
      uint256 epoch = IAztecRollup(ROLLUP).getEpochForCheckpoint(_args.end);
      require(
        isObservedNow(epoch, _args.start, first) && isObservedNow(epoch, _args.start, _args.end),
        SubmissionGuard__NotObserved()
      );
    }
  }

  function isObservedNow(uint256 _epoch, uint256 _start, uint256 _checkpoint) private view returns (bool) {
    (uint256 checkpoint, uint256 observedAt) = IRelayVault(VAULT).getProofObservation(_epoch, _checkpoint - _start);
    return checkpoint == _checkpoint && observedAt == block.timestamp;
  }

  function canBePaid(address _account) private view returns (bool) {
    return _account != address(0) && _account != VAULT;
  }

  function pack(SubmissionPlan calldata _plan) private view returns (uint256) {
    return uint256(keccak256(abi.encode(_plan))) << BLOCK_NUMBER_BITS | block.number;
  }
}
