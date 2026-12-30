// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @title RelayTestAnswerLib
 * @author Aztec Labs
 * @notice The arguments that relayers have to resolve for test requests. Everyone can compute them, so a response is
 * either right or wrong, no matter who gave it or when.
 */
library RelayTestAnswerLib {
  bytes32 private constant TAG = "AZTEC_RELAY_TEST_ANSWER_V1";

  error RelayTestAnswer__WrongAnswer(bytes32 question, bytes answer);

  /// @notice Rejects anything other than the answer to a question
  function requireAnswer(bytes32 _question, bytes calldata _answer) internal pure {
    bool isRight = _answer.length == 32 && bytes32(_answer) == computeAnswer(_question);
    require(isRight, RelayTestAnswer__WrongAnswer(_question, _answer));
  }

  function computeAnswer(bytes32 _question) internal pure returns (bytes32) {
    return keccak256(bytes.concat(TAG, _question));
  }
}
