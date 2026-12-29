// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {
  GenesisState,
  IRollup,
  PublicInputArgs,
  RollupConfigInput,
  SubmitEpochRootProofArgs
} from "@aztec/core/interfaces/IRollup.sol";
import {EthPerFeeAssetE12, EthValue} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {Slot, Timestamp} from "@aztec/core/libraries/TimeLib.sol";
import {CommitteeAttestations} from "@aztec/core/libraries/rollup/AttestationLib.sol";
import {ProposedHeader} from "@aztec/core/libraries/rollup/ProposedHeaderLib.sol";
import {ProposeArgs} from "@aztec/core/libraries/rollup/ProposeLib.sol";
import {Bps, RewardConfig} from "@aztec/core/libraries/rollup/RewardLib.sol";
import {RewardBoostConfig} from "@aztec/core/reward-boost/RewardBooster.sol";
import {IRewardDistributor} from "@aztec/governance/interfaces/IRewardDistributor.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Signature} from "@aztec/shared/libraries/SignatureLib.sol";
import {RollupArtifacts} from "./RollupArtifacts.sol";

/**
 * @notice Deploys the published rollup with its constructor, and moves its chain with real proposals and proofs
 * @dev Its verifier is the published mock, which accepts any proof. It has no committee, so nobody attests. All
 * blobs are empty: their commitment is the point at infinity, for which KZG proofs are easy.
 */
abstract contract DeployedRollupFixture is RollupArtifacts {
  uint256 internal constant ROLLUP_VERSION = 6;
  uint256 internal constant SLOT_DURATION = 72;
  uint256 internal constant EPOCH_DURATION = 32;
  uint256 internal constant CHECKPOINT_REWARD = 500e18;
  uint256 internal constant CHECKPOINT_FEE = 3e18;

  bytes private constant INFINITY =
    hex"c00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

  IRollup internal rollup;
  TestERC20 internal token;
  address internal verifier;
  address internal sequencer = makeAddr("sequencer");
  uint256 internal genesisTime;
  /// @dev The root of the messages of the next checkpoints. If it is zero, each one has another root without messages.
  bytes32 internal messageRoot;
  /// @dev By how many basis points the next proposals change the price of the token
  int256 internal priceModifierBps;

  mapping(uint256 checkpoint => ProposedHeader header) private headers;

  function deployRollup() internal {
    vm.warp(1_800_000_000);
    vm.fee(1 gwei);
    genesisTime = block.timestamp;
    token = TestERC20(
      deployCode(string.concat(ARTIFACTS, "TestERC20.sol/TestERC20.json"), abi.encode("", "", address(this)))
    );
    address gse =
      deployCode(string.concat(ARTIFACTS, "GSE.sol/GSE.json"), abi.encode(address(this), token, 100e18, 50e18));
    verifier = deployCode(string.concat(ARTIFACTS, "MockVerifier.sol/MockVerifier.json"));
    // Pays the rollup only what is earmarked for it, so it needs no registry.
    IRewardDistributor distributor = IRewardDistributor(
      deployCode(
        string.concat(ARTIFACTS, "RewardDistributor.sol/RewardDistributor.json"), abi.encode(token, registry())
      )
    );

    string[] memory libraries = new string[](6);
    libraries[0] = "AttesterExitExtLib";
    libraries[1] = "EpochProofExtLib";
    libraries[2] = "RewardExtLib";
    libraries[3] = "RollupOperationsExtLib";
    libraries[4] = "SlasherDeploymentExtLib";
    libraries[5] = "ValidatorOperationsExtLib";
    GenesisState memory genesis = GenesisState({
      vkTreeRoot: "vk tree", protocolContractsHash: "protocol contracts", genesisArchiveRoot: bytes32(uint256(1))
    });
    bytes memory code = bytes.concat(
      linkRollupCode(".bytecode.object", libraries),
      abi.encode(token, token, gse, verifier, address(this), genesis, rollupConfig(distributor))
    );
    address deployed;
    assembly {
      deployed := create(0, add(code, 32), mload(code))
    }
    require(deployed != address(0), "the rollup was not deployed");
    rollup = IRollup(deployed);

    token.mint(address(this), 1000 * CHECKPOINT_REWARD);
    token.approve(address(distributor), type(uint256).max);
    distributor.subsidizeAddress(deployed, 1000 * CHECKPOINT_REWARD);
    token.mint(address(rollup.getFeeAssetPortal()), 1000 * CHECKPOINT_FEE);
  }

  /// @dev Proposes one checkpoint in each of the given slots of an epoch, counted from its start
  function propose(uint256 _epoch, uint256 _firstSlot, uint256 _count) internal {
    for (uint256 i = 0; i < _count; i++) {
      proposeAt(_epoch * EPOCH_DURATION + _firstSlot + i);
    }
  }

  function makeProof(uint256 _start, uint256 _end, address _prover)
    internal
    view
    returns (SubmitEpochRootProofArgs memory args)
  {
    args.start = _start;
    args.end = _end;
    args.args = PublicInputArgs({
      previousArchive: rollup.archiveAt(_start - 1),
      endArchive: rollup.archiveAt(_end),
      outHash: headers[_end].outHash,
      previousInboxRollingHash: 0,
      endInboxRollingHash: 0,
      proverId: _prover
    });
    args.headers = new ProposedHeader[](_end - _start + 1);
    for (uint256 i = 0; i < args.headers.length; i++) {
      args.headers[i] = headers[_start + i];
    }
    args.blobInputs = abi.encodePacked(blobHash(), bytes32(uint256(5)), bytes32(0), INFINITY, INFINITY);
    // As long as a real one
    args.proof = new bytes(14_000);
  }

  function slotTime(uint256 _slot) internal view returns (uint256) {
    return genesisTime + _slot * SLOT_DURATION;
  }

  function proposeAt(uint256 _slot) private {
    vm.warp(slotTime(_slot));
    bytes memory blobs = bytes.concat(hex"01", INFINITY);
    bytes32[] memory blobHashes = new bytes32[](1);
    blobHashes[0] = blobHash();
    vm.blobhashes(blobHashes);
    (, bytes32 blobsHash,) = rollup.validateBlobs(blobs);

    uint256 checkpoint = rollup.getPendingCheckpointNumber() + 1;
    ProposedHeader memory header;
    header.lastArchiveRoot = rollup.archive();
    header.blobsHash = blobsHash;
    header.outHash =
      messageRoot != 0 ? messageRoot : bytes32(uint256(keccak256(abi.encode("out hash", checkpoint))) >> 8);
    header.slotNumber = Slot.wrap(_slot);
    header.timestamp = Timestamp.wrap(block.timestamp);
    header.coinbase = sequencer;
    header.gasFees.feePerL2Gas = uint128(rollup.getManaMinFeeAt(Timestamp.wrap(block.timestamp), true));
    header.totalManaUsed = 1e6;
    header.accumulatedFees = CHECKPOINT_FEE;
    headers[checkpoint] = header;

    ProposeArgs memory args;
    args.archive = bytes32(uint256(keccak256(abi.encode("archive", checkpoint))) >> 8);
    args.header = header;
    args.oracleInput.feeAssetPriceModifier = priceModifierBps;
    rollup.propose(args, CommitteeAttestations("", ""), new address[](0), Signature(0, 0, 0), blobs);
    vm.blobhashes(new bytes32[](0));
  }

  /// @dev The registry only has to say that this rollup is not the canonical one
  function registry() private returns (address mock) {
    mock = makeAddr("registry");
    vm.mockCall(mock, abi.encodeWithSignature("getCanonicalRollup()"), abi.encode(address(0)));
  }

  function blobHash() private pure returns (bytes32) {
    return bytes32((uint256(sha256(INFINITY)) & (type(uint256).max >> 8)) | (1 << 248));
  }

  function rollupConfig(IRewardDistributor _distributor) private pure returns (RollupConfigInput memory config) {
    config.aztecSlotDuration = SLOT_DURATION;
    config.aztecEpochDuration = EPOCH_DURATION;
    config.lagInEpochsForValidatorSet = 2;
    config.lagInEpochsForRandao = 1;
    config.aztecProofSubmissionEpochs = 1;
    config.manaTarget = 100e6;
    config.exitDelaySeconds = 1 days;
    config.version = uint32(ROLLUP_VERSION);
    config.provingCostPerMana = EthValue.wrap(100);
    config.initialEthPerFeeAsset = EthPerFeeAssetE12.wrap(1e7);
    config.rewardConfig.rewardDistributor = _distributor;
    config.rewardConfig.sequencerBps = Bps.wrap(5000);
    config.rewardConfig.checkpointReward = uint96(CHECKPOINT_REWARD);
    config.rewardBoostConfig =
      RewardBoostConfig({increment: 100_000, maxScore: 1_000_000, a: 5000, minimum: 100_000, k: 1_000_000});
    config.stakingQueueConfig.normalFlushSizeMin = 1;
    config.stakingQueueConfig.normalFlushSizeQuotient = 1;
    config.stakingQueueConfig.maxQueueFlushSize = 1;
    config.ethereumSlotDuration = 12;
  }
}
