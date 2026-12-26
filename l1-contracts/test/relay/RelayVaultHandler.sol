// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {FeePolicy} from "@aztec-node/relay/libraries/FeeScheduleLib.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SettlementFixture, Withdrawal} from "./SettlementFixture.sol";

contract FailingTarget {
  fallback() external {
    revert();
  }
}

/**
 * @notice Runs the operations of the vault with real executors and messages, and keeps the balances that it expects
 * @dev A few accounts take all the roles, so that one can be the payee, the prover and the recipient of fees at once
 */
contract RelayVaultHandler is SettlementFixture {
  /// @dev A request, and what the model knows about it
  struct Entry {
    RelayCall relayCall;
    RelayTerms terms;
    bool canSucceed;
    OutboxWitness witness;
    bool isProven;
    address prover;
    uint256 observedAt;
    address payee;
    uint256 gasPayment;
    bool isSettled;
  }

  /// @dev A withdrawal that the ledger already took from the balance of its app
  struct WithdrawalEntry {
    Withdrawal withdrawal;
    OutboxWitness witness;
    bool isProven;
    bool isPaid;
  }

  uint256 public constant ACTORS = 3;
  /// @dev An authority that has an executor from the start, but that the vault only gets to know later
  uint16 private constant LATE_ID = 7;
  uint16 private constant UNKNOWN_ID = 8;

  /// @dev What the vault holds for the ledger: the balances of apps, credits on their way, reservations, and
  /// withdrawals that are not paid yet
  uint256 public available;
  uint256 public reserved;
  uint256 public withdrawing;
  uint256 public donated;
  mapping(bytes32 app => uint256 amount) public pendingCredits;
  mapping(address account => uint256 amount) public claimable;
  mapping(address account => uint256 amount) public received;

  Entry[] private entries;
  WithdrawalEntry[] private withdrawals;
  FeePolicy[] private policies;
  RelayExecutor private lateExecutor;
  address private failingTarget = address(new FailingTarget());
  bool private isLateRegistered;
  uint256 private messageCount;
  uint256 private epoch;
  uint256 private lastProven;
  /// @dev Witnesses of the requests whose tip returned before its deadline, since nobody could observe their proof
  OutboxWitness[] private lostTips;
  /// @dev The epochs with an observation
  mapping(uint256 epoch => bool isObserved) private observedEpochs;

  constructor() {
    deployVault();
    lateExecutor = new RelayExecutor(rollup, LEDGER, vault, LATE_ID);
    // The checkpoints of the fixture have no fees, so the rollup would have no price.
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getEthPerFeeAsset, ()), abi.encode(1e12));
    // A run lasts a few days, less than the notice of a fee. So schedule some that change during the run.
    for (uint256 i = 0; i < 10; i++) {
      addPolicy(uint40(block.timestamp + 7 days + 1 + i * 8 hours), uint16(1000 * (i + 1)), actorOf(i));
    }
    vm.warp(block.timestamp + 7 days + 1);
  }

  function deposit(uint256 _app, uint256 _depositor, uint256 _amount) external {
    bytes32 app = appOf(_app);
    address depositor = makeAddr(string.concat("depositor", vm.toString(_depositor % ACTORS)));
    uint256 amount = bound(_amount, 1, type(uint128).max);
    mintAndApprove(depositor, amount);

    vm.recordLogs();
    vm.prank(depositor);
    relayVault.deposit(app, amount);
    assertCreditSent(app, depositor, amount, messageCount++);
    available += amount;
  }

  /// @dev Makes a request with a call, a reward for a proof, or both
  function request(uint256 _app, uint256 _seed) external {
    uint256 kind = pick(_seed, "kind", 4);
    bool canSucceed = pick(_seed, "target", 4) > 0;
    RelayCall memory relayCall = buildSimpleCall(canSucceed ? address(target) : failingTarget);
    RelayTerms memory terms;
    uint256 maxTip = min(available / 8, type(uint80).max);
    if (kind == 0) {
      relayCall.request.payloadHash = 0;
    } else {
      terms.maxTotalGasLimit = uint32(relayCall.request.a);
      terms.maxArgsLen = 4096;
      // The price of gas is around 1.5 gwei, so this is sometimes a limit and sometimes not.
      terms.maxAztecPerGas = uint64(pick(_seed, "price", 3 gwei));
      if (uint256(terms.maxTotalGasLimit) * terms.maxAztecPerGas > available / 2) terms.maxAztecPerGas = 0;
      terms.maxPriorityAztecPerGas = type(uint64).max;
      terms.relayTip = uint80(pick(_seed, "relay tip", maxTip + 1));
      terms.deadline = uint40(block.timestamp + 1 + pick(_seed, "deadline", 12 hours));
      terms.executionAuthorityId = [0, 0, LATE_ID, UNKNOWN_ID][pick(_seed, "authority", 4)];
    }
    if (kind != 1) {
      terms.latencyTip = uint80(pick(_seed, "latency tip", maxTip + 1));
      terms.latencyDeadline = uint40(block.timestamp + 1 + pick(_seed, "latency deadline", 12 hours));
    }
    relayCall.request.app = appOf(_app);
    setTerms(relayCall, terms);

    Entry storage entry = entries.push();
    entry.relayCall = relayCall;
    entry.terms = terms;
    entry.canSucceed = canSucceed;
    uint256 reservation = reservationOf(terms);
    available -= reservation;
    reserved += reservation;
  }

  /// @dev Rarely takes all, since requests need funds. Some withdrawals only differ in their salt.
  function withdraw(uint256 _app, uint256 _recipient, uint256 _seed) external {
    uint256 most = min(available, type(uint128).max);
    if (most == 0) {
      return;
    }
    uint256 part = pick(_seed, "part", 8);
    uint256 amount = part == 0 ? most : part == 1 ? 1 : 1 + pick(_seed, "amount", most) / 8;
    WithdrawalEntry storage entry = withdrawals.push();
    entry.withdrawal = Withdrawal({
      app: appOf(_app), salt: bytes32(withdrawals.length), amount: uint128(amount), recipient: actorOf(_recipient)
    });
    available -= amount;
    withdrawing += amount;
  }

  function execute(uint256 _seed, uint256 _payee) external {
    vm.fee(1 gwei);
    vm.txGasPrice(1 gwei + pick(_seed, "priority", 1 gwei));
    uint256 first = pick(_seed, "entry", entries.length + 1);
    for (uint256 i = 0; i < entries.length; i++) {
      Entry storage entry = entries[(first + i) % entries.length];
      if (entry.payee == address(0) && entry.terms.deadline >= block.timestamp && canExecute(entry.terms)) {
        RelayExecutor chosen = entry.terms.executionAuthorityId == LATE_ID ? lateExecutor : executor;
        if (!entry.canSucceed) vm.expectPartialRevert(IRelayExecutor.TargetCallFailed.selector);
        chosen.execute(entry.relayCall, actorOf(_payee));
        if (entry.canSucceed) {
          entry.payee = actorOf(_payee);
          (, entry.gasPayment) = chosen.getReceipt(requestId(entry.relayCall));
        }
        return;
      }
    }
  }

  /// @dev Proves a new epoch with up to six messages, of which up to four are requests and the others withdrawals, in
  /// one proof or in two of different provers
  function proveEpoch(uint256 _seed) external {
    uint256[] memory ids = new uint256[](6);
    uint256 count = 0;
    bytes32[32] memory leaves;
    for (uint256 i = 0; i < entries.length && count < 4; i++) {
      if (!entries[i].isProven) {
        leaves[count] = requestMessageHash(entries[i].relayCall);
        ids[count++] = i;
      }
    }
    // The IDs of the withdrawals follow the ones of the requests.
    for (uint256 i = 0; i < withdrawals.length && count < ids.length; i++) {
      if (!withdrawals[i].isProven) {
        leaves[count] = withdrawalMessageHash(withdrawals[i].withdrawal);
        ids[count++] = entries.length + i;
      }
    }
    epoch = (block.timestamp - genesisTime) / (SLOT_DURATION * EPOCH_DURATION) + 1;
    if (count == 0) {
      lastProven = propose(epoch, 0, 1);
      prove(lastProven, lastProven, actorOf(_seed), EMPTY_OUT_HASH);
      return;
    }
    uint256 start = lastProven + 1;
    lastProven = propose(epoch, 0, count);
    uint256 split = pick(_seed, "split", count);
    if (split > 0) {
      proveUpTo(ids, 0, split, start, leaves, proverOf(pick(_seed, "first prover", 5)));
      if (pick(_seed, "record", 2) == 0) recordProof(split);
    }
    proveUpTo(ids, split, count, start, leaves, proverOf(pick(_seed, "last prover", 5)));
  }

  function recordProof(uint256 _count) public {
    relayVault.recordProvenCheckpoint(uint8(_count));
    observe(epoch);
  }

  /// @dev Settles a few requests, some of which may have no outcome yet. Sometimes the last one is there twice.
  function settle(uint256 _seed) external {
    uint256[] memory ids = new uint256[](6);
    uint256 count = 0;
    uint256 limit = 1 + pick(_seed, "count", 5);
    bool takesAll = pick(_seed, "all", 4) == 0;
    uint256 first = pick(_seed, "first", entries.length + 1);
    bool succeeds = true;
    for (uint256 i = 0; i < entries.length && count < limit; i++) {
      uint256 id = (first + i) % entries.length;
      if (entries[id].isProven && !entries[id].isSettled && (takesAll || isResolved(entries[id]))) {
        succeeds = succeeds && isResolved(entries[id]);
        ids[count++] = id;
      }
    }
    if (count > 0 && pick(_seed, "twice", 8) == 0) {
      ids[count] = ids[count - 1];
      count++;
      succeeds = false;
    }

    Settlement[] memory items = new Settlement[](count);
    for (uint256 i = 0; i < count; i++) {
      items[i] = Settlement({request: entries[ids[i]].relayCall.request, paymentWitness: entries[ids[i]].witness});
    }
    try relayVault.settle(items) {
      assertTrue(succeeds, "settled too early or twice");
      for (uint256 i = 0; i < count; i++) {
        settleModel(entries[ids[i]]);
      }
    } catch {
      assertFalse(succeeds, "failed to settle");
    }
  }

  /// @dev Tries a proven withdrawal, sometimes one that was already paid, or with another recipient or amount
  function finalizeWithdrawal(uint256 _seed) external {
    uint256 first = pick(_seed, "first", withdrawals.length + 1);
    bool repeats = pick(_seed, "repeat", 4) == 0;
    for (uint256 i = 0; i < withdrawals.length; i++) {
      WithdrawalEntry storage entry = withdrawals[(first + i) % withdrawals.length];
      if (!entry.isProven || (entry.isPaid && !repeats)) continue;

      Withdrawal memory withdrawal = entry.withdrawal;
      uint256 change = pick(_seed, "change", 8);
      if (change == 0) withdrawal.recipient = makeAddr("thief");
      if (change == 1) withdrawal.amount += withdrawal.amount == type(uint128).max ? 0 : 1;
      bool isChanged = keccak256(abi.encode(withdrawal)) != keccak256(abi.encode(entry.withdrawal));
      bool succeeds = !entry.isPaid && !isChanged;
      (bool success,) = vault.call(encodeFinalize(withdrawal, listOf(entry.witness)));
      assertEq(success, succeeds, "outcome of a withdrawal");
      if (success) {
        entry.isPaid = true;
        withdrawing -= withdrawal.amount;
        received[withdrawal.recipient] += withdrawal.amount;
      }
      return;
    }
  }

  function pushCredits(uint256 _app) external {
    bytes32 app = appOf(_app);
    uint256 pending = pendingCredits[app];
    if (pending == 0) {
      vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__NoPendingCredits.selector, app));
      relayVault.pushCredits(app);
      return;
    }
    uint256 amount = min(pending, type(uint128).max);

    vm.recordLogs();
    relayVault.pushCredits(app);
    assertCreditSent(app, address(0), amount, messageCount++);
    pendingCredits[app] = pending - amount;
    available += amount;
  }

  function collect(uint256 _beneficiary) external {
    address beneficiary = actorOf(_beneficiary);
    relayVault.collect(beneficiary);
    received[beneficiary] += claimable[beneficiary];
    claimable[beneficiary] = 0;
  }

  /// @dev Tokens that nobody deposited belong to nobody
  function donate(uint256 _amount) external {
    uint256 amount = bound(_amount, 1, type(uint128).max);
    token.mint(vault, amount);
    donated += amount;
  }

  function advance(uint256 _time) external {
    vm.warp(block.timestamp + bound(_time, 1, 1 days));
  }

  function scheduleFee(uint256 _seed) external {
    uint40 effectiveAt = uint40(block.timestamp + 7 days + 1 + pick(_seed, "time", 1 days));
    if (policies.length > 0 && policies[policies.length - 1].effectiveAt >= effectiveAt) {
      return;
    }
    addPolicy(effectiveAt, uint16(pick(_seed, "share", 10_001)), actorOf(_seed));
  }

  /// @dev Late in most runs, so that some requests expire first, with a receipt that the vault cannot see
  function registerLateExecutor(uint256 _seed) external {
    if (pick(_seed, "register", 4) == 0 && !isLateRegistered) {
      isLateRegistered = true;
      vm.prank(governance);
      relayVault.registerExecutionAuthority(LATE_ID, address(lateExecutor));
    }
  }

  function getContracts() external view returns (RelayVault, IERC20) {
    return (relayVault, token);
  }

  /// @dev Whether the vault has an observation of a proof whose tip it returned because that could not happen
  function hasObservedALostTip() external view returns (bool) {
    for (uint256 i = 0; i < lostTips.length; i++) {
      (uint256 checkpoint,) = relayVault.getProofObservation(lostTips[i].epoch, lostTips[i].leafIndex);
      if (checkpoint != 0) return true;
    }
    return false;
  }

  function actorOf(uint256 _index) public returns (address) {
    return makeAddr(string.concat("actor", vm.toString(_index % ACTORS)));
  }

  function appOf(uint256 _index) public pure returns (bytes32) {
    return bytes32(uint256(APP) + _index % ACTORS);
  }

  function addPolicy(uint40 _effectiveAt, uint16 _bps, address _recipient) private {
    vm.prank(governance);
    relayVault.scheduleFeePolicy(_effectiveAt, _bps, _recipient);
    policies.push(FeePolicy({effectiveAt: _effectiveAt, bps: _bps, recipient: _recipient}));
  }

  /// @dev Adds the shares of a request to the balances
  function settleModel(Entry storage _entry) private {
    RelayTerms memory terms = _entry.terms;
    uint256 returned = reservationOf(terms);
    reserved -= returned;
    _entry.isSettled = true;

    if (isPayable(_entry)) {
      received[_entry.payee] += _entry.gasPayment + chargeModel(terms.relayTip, terms.deadline);
      returned -= _entry.gasPayment + terms.relayTip;
    }
    if (terms.latencyTip > 0) {
      uint256 itsEpoch = _entry.witness.epoch;
      bool isObservable = itsEpoch == epoch || observedEpochs[itsEpoch];
      if (_entry.observedAt == 0 && block.timestamp <= terms.latencyDeadline) {
        if (isObservable) observe(itsEpoch);
        else lostTips.push(_entry.witness);
      }
      bool isTimely = _entry.observedAt != 0 && _entry.observedAt <= terms.latencyDeadline;
      if (isTimely && _entry.prover != address(0) && _entry.prover != vault) {
        claimable[_entry.prover] += chargeModel(terms.latencyTip, terms.latencyDeadline);
        returned -= terms.latencyTip;
      }
    }
    pendingCredits[_entry.relayCall.request.app] += returned;
  }

  function chargeModel(uint256 _tip, uint256 _deadline) private returns (uint256) {
    for (uint256 i = policies.length; i > 0; i--) {
      FeePolicy memory policy = policies[i - 1];
      if (policy.effectiveAt <= _deadline) {
        uint256 fee = _tip * policy.bps / 10_000;
        claimable[policy.recipient] += fee;
        return _tip - fee;
      }
    }
    return _tip;
  }

  /// @dev Observes all that is proven of an epoch
  function observe(uint256 _epoch) private {
    for (uint256 i = 0; i < entries.length; i++) {
      Entry storage entry = entries[i];
      if (entry.isProven && entry.witness.epoch == _epoch) {
        observedEpochs[_epoch] = true;
        if (entry.observedAt == 0) entry.observedAt = block.timestamp;
      }
    }
  }

  function proveUpTo(
    uint256[] memory _ids,
    uint256 _from,
    uint256 _to,
    uint256 _start,
    bytes32[32] memory _leaves,
    address _prover
  ) private {
    (bytes32 root, OutboxWitness[] memory witnesses) = buildEpoch(epoch, _leaves, _to);
    prove(_start, _start + _to - 1, _prover, root);
    for (uint256 i = _from; i < _to; i++) {
      if (_ids[i] >= entries.length) {
        WithdrawalEntry storage withdrawal = withdrawals[_ids[i] - entries.length];
        withdrawal.witness = witnesses[i];
        withdrawal.isProven = true;
        continue;
      }
      Entry storage entry = entries[_ids[i]];
      entry.witness = witnesses[i];
      entry.isProven = true;
      entry.prover = _prover;
    }
  }

  /// @dev Some provers cannot earn anything
  function proverOf(uint256 _index) private returns (address) {
    if (_index < 2) return _index == 0 ? address(0) : vault;
    return actorOf(_index);
  }

  /// @dev Whether the outcome of a request is known. The one of its proof always is, once it is proven.
  function isResolved(Entry storage _entry) private view returns (bool) {
    return isPayable(_entry) || block.timestamp > _entry.terms.deadline;
  }

  function isPayable(Entry storage _entry) private view returns (bool) {
    return _entry.payee != address(0) && (_entry.terms.executionAuthorityId != LATE_ID || isLateRegistered);
  }

  function canExecute(RelayTerms memory _terms) private pure returns (bool) {
    return _terms.deadline != 0 && _terms.executionAuthorityId != UNKNOWN_ID;
  }

  function reservationOf(RelayTerms memory _terms) private pure returns (uint256) {
    return uint256(_terms.maxTotalGasLimit) * _terms.maxAztecPerGas + _terms.relayTip + _terms.latencyTip;
  }

  /// @dev A random number below a limit, for one use of a seed
  function pick(uint256 _seed, string memory _use, uint256 _limit) private pure returns (uint256) {
    return uint256(keccak256(abi.encode(_seed, _use))) % _limit;
  }

  function min(uint256 _a, uint256 _b) private pure returns (uint256) {
    return _a < _b ? _a : _b;
  }
}
