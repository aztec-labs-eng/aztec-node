// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayGasLib} from "@aztec-node/relay/libraries/RelayGasLib.sol";
import {
  MAX_WITNESS_PATH_LENGTH,
  MIN_WITNESS_PATH_LENGTH,
  OutboxWitness,
  RESOLVED_ARGS_FLAG,
  WITNESS_HEADER_LENGTH,
  WITNESSES_FLAG
} from "@aztec-node/relay/RelayTypes.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {MerkleLib} from "@aztec/core/libraries/crypto/MerkleLib.sol";

/**
 * @notice What the descriptor of a request says about its call, besides the type that selects the off-chain handler
 * @param target - The contract to call
 * @param selector - The function to call
 * @param flags - Which arguments the executor appends, and what it verifies
 * @param messageCount - The number of messages that the call depends on
 */
// It fits in one slot.
// solhint-disable-next-line gas-struct-packing
struct CallDescriptor {
  address target;
  bytes4 selector;
  uint8 flags;
  uint8 messageCount;
}

/**
 * @title RelayCallLib
 * @author Aztec Labs
 * @notice Reads the calldata of the executor, and builds the call to the target of a request
 */
library RelayCallLib {
  uint256 private constant WORD = 32;
  uint256 private constant SELECTOR_LENGTH = 4;

  /// @dev Position in the calldata of the offset of the relay call, which is the first of two arguments
  uint256 private constant CALL_POINTER = 4;
  uint256 private constant CALL_OFFSET = 64;
  uint256 private constant CALL_START = CALL_POINTER + CALL_OFFSET;
  /// @dev A relay call has eight static words and the offsets of four byte strings
  uint256 private constant CALL_STATIC_LENGTH = 8 * WORD;
  uint256 private constant CALL_BYTE_STRINGS = 4;
  uint256 private constant CALL_HEAD_LENGTH = CALL_STATIC_LENGTH + CALL_BYTE_STRINGS * WORD;

  /// @dev Offset of the path in the encoding of a witness, after three static words and the offset itself
  uint256 private constant WITNESS_PATH_OFFSET = 4 * WORD;
  /// @dev Offset of the witnesses in the encoding of the tuple of witnesses and resolved arguments
  uint256 private constant TUPLE_HEAD_LENGTH = 2 * WORD;

  error RelayCall__NonCanonicalCalldata();
  error RelayCall__InvalidDescriptor(bytes32 descriptor);
  error RelayCall__InvalidWitness(uint256 index);
  error RelayCall__TrailingWitnessBytes(uint256 length);
  error RelayCall__InvalidRequestWitness();
  error RelayCall__MissingRoot(uint256 epoch, uint256 numCheckpointsInEpoch);
  error RelayCall__MessageAlreadyConsumed(uint256 epoch, uint256 leafId);
  error RelayCall__UnexpectedResolvedArgs();

  /**
   * @notice Checks that a proven epoch has an unconsumed message, without consuming it
   * @dev Reverts if the Outbox has no root for the checkpoints of the witness, if no path leads to the root, or if the
   * message was already consumed. Membership is authenticated before checking consumption.
   * @param _outbox - The Outbox
   * @param _messageHash - The hash of the message
   * @param _packed - The witness of the message, whose format is valid
   */
  function requireProvenMessage(IAztecOutbox _outbox, bytes32 _messageHash, bytes calldata _packed) internal view {
    (uint256 epoch, uint256 numCheckpointsInEpoch, uint256 leafIndex, bytes32[] calldata path) =
      readRequestWitness(_packed);
    bytes32 root = _outbox.getRootData(epoch, numCheckpointsInEpoch);
    require(root != 0, RelayCall__MissingRoot(epoch, numCheckpointsInEpoch));
    MerkleLib.verifyMembership(path, _messageHash, leafIndex, root);
    uint256 leafId = (1 << path.length) + leafIndex;
    require(!_outbox.hasMessageBeenConsumedAtEpoch(epoch, leafId), RelayCall__MessageAlreadyConsumed(epoch, leafId));
  }

  /**
   * @notice Checks that the calldata of the current call to `execute` or `executeAndSettle` is canonically encoded
   * @dev Rejects offsets other than the ones of the standard encoder, dirty padding, and missing or extra bytes. After
   * it, the length of the calldata only depends on the ones of the byte strings, none of which exceeds it.
   */
  function requireCanonicalCalldata() internal pure {
    require(loadCalldata(CALL_POINTER) == CALL_OFFSET, RelayCall__NonCanonicalCalldata());

    uint256 offset = CALL_HEAD_LENGTH;
    for (uint256 i = 0; i < CALL_BYTE_STRINGS; i++) {
      uint256 length = loadCalldata(CALL_START + offset);
      require(
        loadCalldata(CALL_START + CALL_STATIC_LENGTH + WORD * i) == offset && length <= msg.data.length,
        RelayCall__NonCanonicalCalldata()
      );
      offset += WORD + RelayGasLib.padToWords(length);
      uint256 usedInLastWord = length % WORD;
      require(
        usedInLastWord == 0 || loadCalldata(CALL_START + offset - WORD) << (8 * usedInLastWord) == 0,
        RelayCall__NonCanonicalCalldata()
      );
    }
    // Reads beyond the end return zeros, so this also rejects truncated calldata.
    require(CALL_START + offset == msg.data.length, RelayCall__NonCanonicalCalldata());
  }

  /**
   * @notice Unpacks the descriptor of a request
   * @dev Reverts if the unused bytes are not zero, or if the payload type is zero. It accepts any flags.
   * @param _descriptor - The descriptor to read
   * @return The call that it describes
   */
  function unpackDescriptor(bytes32 _descriptor) internal pure returns (CallDescriptor memory) {
    uint256 word = uint256(_descriptor);
    uint256 payloadType = word >> 208;
    require(payloadType != 0 && payloadType <= type(uint32).max, RelayCall__InvalidDescriptor(_descriptor));

    // The casts keep the low bits of the shifted word, which are the ones of each value.
    // forge-lint: disable-next-item(unsafe-typecast)
    return CallDescriptor({
      target: address(uint160(word >> 48)),
      selector: bytes4(uint32(word >> 16)),
      flags: uint8(word >> 8),
      messageCount: uint8(word)
    });
  }

  /**
   * @notice Computes the hash by which a request commits to its payload
   * @param _relayCall - The parts of the payload
   * @return The hash, as a field element
   */
  function computePayloadHash(RelayCall calldata _relayCall) internal pure returns (bytes32) {
    // The library of the protocol would take a copy of the arguments in memory, and hash another one. This hashes the
    // one that the encoder leaves in free memory, which the target call then overwrites.
    bytes32 fixedArgsHash = sha256(_relayCall.fixedArgs) >> 8;
    return Hash.sha256ToField(
      abi.encode(_relayCall.descriptor, fixedArgsHash, _relayCall.messageDigest, _relayCall.handlerDataHash)
    );
  }

  /**
   * @notice Checks what the relayer adds to the call, and computes the length of the arguments of the target
   * @dev It allocates no memory, so the length can be checked before building the arguments
   * @param _relayCall - The call, in canonical calldata
   * @param _descriptor - The unpacked descriptor of the call, whose flags match its number of messages
   * @return The length in bytes, without the selector
   */
  function computeTargetArgsLength(RelayCall calldata _relayCall, CallDescriptor memory _descriptor)
    internal
    pure
    returns (uint256)
  {
    requireValidWitnesses(_relayCall.packedWitnesses, _descriptor.messageCount);
    bool takesWitnesses = RelayGasLib.hasFlag(_descriptor.flags, WITNESSES_FLAG);
    bool takesResolvedArgs = RelayGasLib.hasFlag(_descriptor.flags, RESOLVED_ARGS_FLAG);
    require(takesResolvedArgs || _relayCall.relayerResolvedArgs.length == 0, RelayCall__UnexpectedResolvedArgs());

    uint256 length = _relayCall.fixedArgs.length;
    if (takesWitnesses) {
      // Each witness takes six words besides its path: its offset, three values, and the offset and length of the path.
      uint256 count = _descriptor.messageCount;
      length += WORD + 6 * WORD * count + _relayCall.packedWitnesses.length - WITNESS_HEADER_LENGTH * count;
    }
    if (takesResolvedArgs) {
      length += WORD + RelayGasLib.padToWords(_relayCall.relayerResolvedArgs.length);
    }
    return takesWitnesses && takesResolvedArgs ? length + TUPLE_HEAD_LENGTH : length;
  }

  /**
   * @notice Builds the calldata of the target: the fixed arguments, and the last one's value if the relayer adds it
   * @dev The fixed arguments end with the offset of the last one, so only its tail is appended
   * @param _relayCall - The call, whose witnesses are valid
   * @param _descriptor - The unpacked descriptor of the call
   * @param _argsLength - The result of `computeTargetArgsLength`
   * @return targetCall - The calldata, with the selector
   */
  function encodeTargetCall(RelayCall calldata _relayCall, CallDescriptor memory _descriptor, uint256 _argsLength)
    internal
    pure
    returns (bytes memory targetCall)
  {
    targetCall = new bytes(SELECTOR_LENGTH + _argsLength);
    uint256 cursor;
    assembly ("memory-safe") {
      cursor := add(targetCall, 32)
    }
    writeWord(cursor, uint256(bytes32(_descriptor.selector)));
    cursor = writeBytes(cursor + SELECTOR_LENGTH, _relayCall.fixedArgs);

    bool takesWitnesses = RelayGasLib.hasFlag(_descriptor.flags, WITNESSES_FLAG);
    if (!RelayGasLib.hasFlag(_descriptor.flags, RESOLVED_ARGS_FLAG)) {
      if (takesWitnesses) {
        writeWitnesses(cursor, _relayCall.packedWitnesses, _descriptor.messageCount);
      }
      return targetCall;
    }
    if (takesWitnesses) {
      uint256 tuple = cursor;
      cursor = writeWitnesses(tuple + TUPLE_HEAD_LENGTH, _relayCall.packedWitnesses, _descriptor.messageCount);
      writeWord(tuple, TUPLE_HEAD_LENGTH);
      writeWord(tuple + WORD, cursor - tuple);
    }
    cursor = writeWord(cursor, _relayCall.relayerResolvedArgs.length);
    writeBytes(cursor, _relayCall.relayerResolvedArgs);
  }

  /**
   * @notice Checks that the bytes are exactly one packed witness, whatever it leads to
   * @param _packed - The witness of the request itself
   */
  function requireValidRequestWitness(bytes calldata _packed) internal pure {
    (bool isValid, uint256 end) = checkWitness(_packed, 0);
    require(isValid && end == _packed.length, RelayCall__InvalidRequestWitness());
  }

  /**
   * @notice Unpacks a single validated witness into an `OutboxWitness`
   * @param _packed - The packed witness, whose format is valid
   * @return The unpacked witness
   */
  function unpackWitness(bytes calldata _packed) internal pure returns (OutboxWitness memory) {
    (uint256 epoch, uint256 numCheckpointsInEpoch, uint256 leafIndex, bytes32[] calldata path) =
      readRequestWitness(_packed);
    return OutboxWitness({epoch: epoch, numCheckpointsInEpoch: numCheckpointsInEpoch, leafIndex: leafIndex, path: path});
  }

  /// @dev Both proof verification and settlement use the same validated request witness.
  function readRequestWitness(bytes calldata _packed)
    private
    pure
    returns (uint256 epoch, uint256 numCheckpointsInEpoch, uint256 leafIndex, bytes32[] calldata path)
  {
    uint256 pathLength;
    (epoch, numCheckpointsInEpoch, leafIndex, pathLength) = loadWitnessHeader(_packed, 0);
    assembly ("memory-safe") {
      path.offset := add(_packed.offset, WITNESS_HEADER_LENGTH)
      path.length := pathLength
    }
  }

  /// @dev Checks that packed witnesses are as many as expected, and that nothing follows them
  function requireValidWitnesses(bytes calldata _packed, uint256 _count) private pure {
    uint256 start = 0;
    for (uint256 i = 0; i < _count; i++) {
      bool isValid;
      (isValid, start) = checkWitness(_packed, start);
      require(isValid, RelayCall__InvalidWitness(i));
    }
    require(start == _packed.length, RelayCall__TrailingWitnessBytes(_packed.length - start));
  }

  /// @dev Checks the format of the packed witness that starts at a position. The end only makes sense if it is valid.
  function checkWitness(bytes calldata _packed, uint256 _start) private pure returns (bool isValid, uint256 end) {
    end = _start + WITNESS_HEADER_LENGTH;
    if (end > _packed.length) {
      return (false, end);
    }
    (, uint256 numCheckpointsInEpoch, uint256 leafIndex, uint256 pathLength) = loadWitnessHeader(_packed, _start);
    end += WORD * pathLength;
    isValid = end <= _packed.length && pathLength >= MIN_WITNESS_PATH_LENGTH && pathLength <= MAX_WITNESS_PATH_LENGTH
      && numCheckpointsInEpoch >= 1 && numCheckpointsInEpoch <= Constants.MAX_CHECKPOINTS_PER_EPOCH
      && leafIndex >> pathLength == 0;
  }

  /// @dev Writes packed witnesses as the encoding of an `OutboxWitness[]`, without its offset
  function writeWitnesses(uint256 _cursor, bytes calldata _packed, uint256 _count) private pure returns (uint256 end) {
    // The offsets of the witnesses count from the first of them.
    uint256 offsets = writeWord(_cursor, _count);
    end = offsets + WORD * _count;
    uint256 start = 0;
    for (uint256 i = 0; i < _count; i++) {
      (uint256 epoch, uint256 numCheckpointsInEpoch, uint256 leafIndex, uint256 pathLength) =
        loadWitnessHeader(_packed, start);
      writeWord(offsets + WORD * i, end - offsets);
      end = writeWord(end, epoch);
      end = writeWord(end, numCheckpointsInEpoch);
      end = writeWord(end, leafIndex);
      end = writeWord(end, WITNESS_PATH_OFFSET);
      end = writeWord(end, pathLength);
      start += WITNESS_HEADER_LENGTH;
      end = writeBytes(end, _packed[start:start + WORD * pathLength]);
      start += WORD * pathLength;
    }
  }

  function writeWord(uint256 _cursor, uint256 _value) private pure returns (uint256 end) {
    assembly ("memory-safe") {
      mstore(_cursor, _value)
    }
    return _cursor + WORD;
  }

  /// @dev Returns the end of the bytes, without the padding, which is zero already
  function writeBytes(uint256 _cursor, bytes calldata _data) private pure returns (uint256 end) {
    assembly ("memory-safe") {
      calldatacopy(_cursor, _data.offset, _data.length)
    }
    return _cursor + _data.length;
  }

  function loadWitnessHeader(bytes calldata _packed, uint256 _start)
    private
    pure
    returns (uint256 epoch, uint256 numCheckpointsInEpoch, uint256 leafIndex, uint256 pathLength)
  {
    uint256 position;
    assembly ("memory-safe") {
      position := add(_packed.offset, _start)
    }
    uint256 header = loadCalldata(position) >> (8 * (WORD - WITNESS_HEADER_LENGTH));
    // The casts keep the bits of each value.
    // forge-lint: disable-next-line(unsafe-typecast)
    return (header >> 80, uint8(header >> 72), uint64(header >> 8), uint8(header));
  }

  function loadCalldata(uint256 _position) private pure returns (uint256 word) {
    assembly ("memory-safe") {
      word := calldataload(_position)
    }
  }
}
