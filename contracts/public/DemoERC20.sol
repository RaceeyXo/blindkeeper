// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title DemoERC20
/// @notice Plaintext demo token with an open faucet, for PublicLend (the transparent twin). 6 decimals, like cUSD/cBNB.
contract DemoERC20 is ERC20 {
    uint256 public constant MAX_DEMO_MINT = 1_000_000 * 10 ** 6;

    error DemoMintTooLarge(uint256 amount);

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        if (amount > MAX_DEMO_MINT) revert DemoMintTooLarge(amount);
        _mint(to, amount);
    }
}
