// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

import {RelayTestAnswerLib} from "@aztec-node/relay/testing/RelayTestAnswerLib.sol";

/**
 * @title RelayTestAnswers
 * @author Aztec Labs
 * @notice Target of test relay requests whose last argument comes from a server or an L1 contract
 * @dev It keeps nothing about the questions, so that nobody can answer the one of a request before the relayer does and
 * make it fail.
 */
contract RelayTestAnswers {
  event Answered(bytes32 indexed question, address indexed caller, bytes32 scenario);

  /**
   * @notice Accepts the answer to a question
   * @param _question - Chosen by whoever makes the request
   * @param _scenario - What the server has to do before it answers. Only there for the resolver and for the event.
   * @param _relayerResolvedArgs - The answer
   */
  function answer(bytes32 _question, bytes32 _scenario, bytes calldata _relayerResolvedArgs) external {
    RelayTestAnswerLib.requireAnswer(_question, _relayerResolvedArgs);
    emit Answered(_question, msg.sender, _scenario);
  }
}
