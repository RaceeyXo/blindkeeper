// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title MockOracle
/// @notice Public price feed for demos and tests. The price is plaintext on purpose: in BlindKeeper only positions are
///         confidential, the market price is public.
/// @dev Price has 8 decimals (1 USD = 1e8), like most Chainlink USD feeds.
contract MockOracle is Ownable {
    uint8 public constant DECIMALS = 8;

    /// @notice Price of one whole collateral token in USD, with 8 decimals.
    uint256 public price;
    /// @notice Timestamp of the last `setPrice`.
    uint256 public updatedAt;

    event PriceUpdated(uint256 price, uint256 updatedAt);

    error ZeroPrice();

    constructor(address initialOwner, uint256 initialPrice) Ownable(initialOwner) {
        _setPrice(initialPrice);
    }

    function decimals() external pure returns (uint8) {
        return DECIMALS;
    }

    function setPrice(uint256 newPrice) external onlyOwner {
        _setPrice(newPrice);
    }

    function _setPrice(uint256 newPrice) private {
        if (newPrice == 0) revert ZeroPrice();
        price = newPrice;
        updatedAt = block.timestamp;
        emit PriceUpdated(newPrice, block.timestamp);
    }
}
