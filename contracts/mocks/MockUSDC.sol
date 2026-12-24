// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title MockUSDC
/// @notice Local stand-in for Zama's USDCMock on BSC testnet (0xF468...124DC): 6 decimals and an open mint capped at
///         1,000,000 USDC per call, the cap measured on chain. Tests only (D-024).
contract MockUSDC is ERC20 {
    uint256 public constant MAX_MINT = 1_000_000 * 10 ** 6;

    error MintTooLarge(uint256 amount);

    constructor() ERC20("USD Coin (Mock)", "USDCMock") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        if (amount > MAX_MINT) revert MintTooLarge(amount);
        _mint(to, amount);
    }
}
