// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";

/// @title MockConfidentialUSDC
/// @notice Local stand-in for Zama's cUSDCMock on BSC testnet (0xbD87...eF9e78): OpenZeppelin's ERC7984ERC20Wrapper,
///         which the on-chain implementation exposes (wrap, unwrap, rate, underlying, setOperator,
///         confidentialTransferFrom), plus the pause switch it also has. No mint: confidential balances come only from
///         wrapping. Tests only (D-024).
contract MockConfidentialUSDC is ZamaBscConfig, ERC7984ERC20Wrapper {
    address public immutable pauser;
    bool public paused;

    error Paused();
    error NotPauser();

    constructor(IERC20 underlying_)
        ERC7984("Confidential USDC (Mock)", "cUSDCMock", "")
        ERC7984ERC20Wrapper(underlying_)
    {
        pauser = msg.sender;
    }

    function setPaused(bool paused_) external {
        if (msg.sender != pauser) revert NotPauser();
        paused = paused_;
    }

    function _update(address from, address to, euint64 amount) internal override returns (euint64) {
        if (paused) revert Paused();
        return super._update(from, to, amount);
    }
}
