// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ProofObservationHarness} from "@aztec-node/mock/ProofObservationHarness.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {RollupFixture} from "./RollupFixture.sol";

/// @notice Forwards calls to another contract, and takes all the gas of one of them, or almost all if it has to succeed
contract GasBurner {
  address private immutable TARGET;
  bytes32 private immutable BURNING_CALL;
  bool private immutable SUCCEEDS;

  constructor(address _target, bytes memory _burningCall, bool _succeeds) {
    TARGET = _target;
    BURNING_CALL = keccak256(_burningCall);
    SUCCEEDS = _succeeds;
  }

  fallback(bytes calldata _data) external returns (bytes memory) {
    if (keccak256(_data) == BURNING_CALL) {
      while (gasleft() > 12_000) {}
      if (!SUCCEEDS) {
        assembly {
          invalid()
        }
      }
    }
    (bool success, bytes memory result) = TARGET.staticcall(_data);
    require(success, "failed");
    return result;
  }
}

/// @dev Each test is one transaction and `setUp` is another, so the calls that a test measures start with cold storage.
/// What they measure leaves out the cost of the transaction itself.
abstract contract ProofObservationGasBase is RollupFixture {
  uint256 internal constant FIRST = 32;
  /// @dev The gas that IRelayVault asks for
  uint256 internal constant RECOMMENDED_GAS = 350_000;

  ProofObservationHarness internal harness;

  function setUp() external {
    vm.warp(1_800_000_000);
    deployRollup();
    harness = new ProofObservationHarness(rollup, outbox);
    propose(0, 1, 31);
    prove(1, 31, address(1));
    propose(1, 0, 32);
    prepare();
  }

  function prepare() internal virtual;

  function checkRecord(ProofObservationHarness _harness, uint8 _count, string memory _name) internal {
    uint256 gasUsed = gasleft();
    _harness.recordProvenCheckpoint{gas: RECOMMENDED_GAS}(_count);
    gasUsed -= gasleft();
    emit log_named_uint(_name, gasUsed);
  }

  function checkResolve(uint256 _index, string memory _name) internal {
    OutboxWitness memory witness =
      OutboxWitness({epoch: 1, numCheckpointsInEpoch: 32, leafIndex: _index, path: new bytes32[](5)});
    uint256 gasUsed = gasleft();
    harness.resolveProver(witness, uint40(block.timestamp));
    gasUsed -= gasleft();
    emit log_named_uint(_name, gasUsed);
  }
}

/// @notice The first observation of an epoch
contract FirstObservationGasTest is ProofObservationGasBase {
  ProofObservationHarness private burnedRoot;
  ProofObservationHarness private burnedEpoch;
  ProofObservationHarness private burnedBoth;

  function prepare() internal override {
    prove(FIRST, FIRST + 3, address(1));
    prove(FIRST, FIRST + 7, address(2));

    address burner = address(new GasBurner(address(outbox), abi.encodeCall(IAztecOutbox.getRootData, (1, 8)), false));
    burnedRoot = new ProofObservationHarness(rollup, IAztecOutbox(burner));
    burner =
      address(new GasBurner(address(rollup), abi.encodeCall(IAztecRollup.getEpochForCheckpoint, (FIRST - 1)), false));
    burnedEpoch = new ProofObservationHarness(IAztecRollup(burner), outbox);
    address slowOutbox = address(new GasBurner(address(outbox), abi.encodeCall(IAztecOutbox.getRootData, (1, 8)), true));
    burnedBoth = new ProofObservationHarness(IAztecRollup(burner), IAztecOutbox(slowOutbox));
  }

  function test_RightCount() external {
    vm.expectCall(address(outbox), abi.encodeCall(IAztecOutbox.getRoots, (1)), 0);
    checkRecord(harness, 8, "right count");
  }

  function test_WithoutCount() external {
    checkRecord(harness, 0, "no count");
  }

  function test_CountWithoutRoot() external {
    checkRecord(harness, 5, "count without a root");
  }

  function test_StaleCount() external {
    checkRecord(harness, 4, "stale count");
  }

  function test_FirstProbeTakesAllItsGas() external {
    checkRecord(burnedRoot, 8, "first probe takes all its gas");
  }

  function test_SecondProbeTakesAllItsGas() external {
    checkRecord(burnedEpoch, 8, "second probe takes all its gas");
  }

  function test_BothProbesTakeAllTheirGas() external {
    checkRecord(burnedBoth, 8, "both probes take all their gas");
  }

  /// @dev Not even if a check of the count takes all the gas that it gets
  function test_NoCountMakesACallFailForLackOfGas() external {
    uint256 snapshot = vm.snapshotState();
    uint256 minGas = 0;
    for (uint256 gasLimit = 50_000; gasLimit <= RECOMMENDED_GAS; gasLimit += 1000) {
      bool succeeds = tryRecord(harness, 0, gasLimit);
      vm.revertToState(snapshot);
      if (succeeds) {
        minGas = minGas == 0 ? gasLimit : minGas;
        assertTrue(tryRecord(harness, 4, gasLimit), "stale count");
        vm.revertToState(snapshot);
        // The contracts that take all the gas add calls of their own.
        assertTrue(tryRecord(burnedRoot, 8, gasLimit + 10_000), "first probe takes all its gas");
        vm.revertToState(snapshot);
        assertTrue(tryRecord(burnedEpoch, 8, gasLimit + 10_000), "second probe takes all its gas");
        vm.revertToState(snapshot);
        assertTrue(tryRecord(burnedBoth, 8, gasLimit + 20_000), "both probes take all their gas");
        vm.revertToState(snapshot);
      }
    }
    emit log_named_uint("least gas to record", minGas);
    assertGt(minGas, 0);
  }

  function tryRecord(ProofObservationHarness _harness, uint8 _count, uint256 _gas) private returns (bool success) {
    try _harness.recordProvenCheckpoint{gas: _gas}(_count) {
      success = true;
    } catch {}
  }
}

/// @notice An epoch with an observation for each of its first 28 checkpoints, which fill all words but the last one
contract LastWordGasTest is ProofObservationGasBase {
  function prepare() internal override {
    for (uint256 i = 0; i < 28; i++) {
      prove(FIRST, FIRST + i, address(1));
      harness.recordProvenCheckpoint();
    }
    prove(FIRST, FIRST + 31, address(2));
  }

  function test_Record() external {
    checkRecord(harness, 32, "observation 29, in a new word");
  }

  function test_ResolveAndExtend() external {
    checkResolve(28, "resolve checkpoint 29, with a new observation");
  }
}

/// @notice An epoch with an observation for each checkpoint
contract FullEpochGasTest is ProofObservationGasBase {
  function prepare() internal override {
    for (uint256 i = 0; i < 32; i++) {
      prove(FIRST, FIRST + i, address(1));
      harness.recordProvenCheckpoint();
    }
  }

  function test_RecordNothingNew() external {
    checkRecord(harness, 32, "nothing new, after 32 observations");
  }

  function test_Resolve() external {
    checkResolve(31, "resolve checkpoint 32, after 32 observations");
  }
}

/// @notice An epoch with a single observation, of a proof that covers a part of it
contract SecondObservationGasTest is ProofObservationGasBase {
  function prepare() internal override {
    prove(FIRST, FIRST + 7, address(1));
    harness.recordProvenCheckpoint();
    prove(FIRST, FIRST + 31, address(2));
  }

  function test_Record() external {
    checkRecord(harness, 32, "second observation");
  }

  function test_ResolveTheFirstProof() external {
    checkResolve(0, "resolve checkpoint 1, proven with 8");
  }

  function test_ResolveAndExtend() external {
    checkResolve(8, "resolve checkpoint 9, with a new observation of 24");
  }
}
