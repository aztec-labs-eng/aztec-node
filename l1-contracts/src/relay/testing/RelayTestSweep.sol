// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";

/**
 * @title RelayTestSweep
 * @author Aztec Labs
 * @notice Target of test relay requests that can only execute once somebody deposits tokens. Each run has its own
 * balance, which goes to the recipient once.
 * @dev Anyone can sweep, also for a run that is waiting for its relay request. The tokens then get to the same
 * recipient, and the request expires.
 */
contract RelayTestSweep {
  using SafeERC20 for IERC20;

  struct Run {
    uint128 balance;
    bool isSwept;
  }

  /// @notice The token of all the runs
  IERC20 public immutable TOKEN;
  /// @notice The only account that can deposit. Requests show the ID of their run before its deposit, so anyone else
  /// could end the run first with a deposit of their own.
  address public immutable DEPOSITOR;
  /// @notice The only account that gets the tokens
  address public immutable RECIPIENT;

  mapping(bytes32 runId => Run run) private runs;

  event Deposited(bytes32 indexed runId, uint256 amount);
  event Swept(bytes32 indexed runId, address indexed caller, uint256 amount);

  error RelayTestSweep__InvalidConfig();
  error RelayTestSweep__NotDepositor(address caller);
  error RelayTestSweep__AlreadySwept(bytes32 runId);
  error RelayTestSweep__NotFunded(bytes32 runId, uint256 balance, uint256 minimum);

  constructor(IERC20 _token, address _depositor, address _recipient) {
    require(
      address(_token) != address(0) && _depositor != address(0) && _recipient != address(0)
        && _recipient != address(this),
      RelayTestSweep__InvalidConfig()
    );
    TOKEN = _token;
    DEPOSITOR = _depositor;
    RECIPIENT = _recipient;
  }

  /// @notice Adds tokens of the depositor to a run that was not swept yet
  function deposit(bytes32 _runId, uint256 _amount) external {
    require(msg.sender == DEPOSITOR, RelayTestSweep__NotDepositor(msg.sender));
    Run storage run = runs[_runId];
    require(!run.isSwept, RelayTestSweep__AlreadySwept(_runId));
    run.balance += SafeCast.toUint128(_amount);
    emit Deposited(_runId, _amount);
    TOKEN.safeTransferFrom(msg.sender, address(this), _amount);
  }

  /// @notice Sends all the tokens of a run to the recipient, if there are any and they are at least the minimum
  function sweep(bytes32 _runId, uint256 _minimum) external {
    Run storage run = runs[_runId];
    require(!run.isSwept, RelayTestSweep__AlreadySwept(_runId));
    uint256 amount = run.balance;
    require(amount > 0 && amount >= _minimum, RelayTestSweep__NotFunded(_runId, amount, _minimum));
    runs[_runId] = Run({balance: 0, isSwept: true});
    emit Swept(_runId, msg.sender, amount);
    TOKEN.safeTransfer(RECIPIENT, amount);
  }

  /// @notice Returns the tokens that a run has, and whether it is over
  function getRun(bytes32 _runId) external view returns (uint256 balance, bool isSwept) {
    Run storage run = runs[_runId];
    return (run.balance, run.isSwept);
  }
}
