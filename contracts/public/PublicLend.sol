// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IPublicPriceFeed {
    function price() external view returns (uint256);
}

/// @title PublicLend
/// @notice The transparent twin of LendingMarket, for the demo: the same market (collateral BNB, debt USD, 6 decimals,
///         8-decimal price, LT in bps), but every amount is public. Anyone can read every position's health and
///         liquidation price, and anyone can liquidate an unhealthy position at a fixed 8% discount. This is what
///         liquidation hunters see on an ordinary lending market, and what BlindKeeper hides.
contract PublicLend {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant PRICE_SCALE = 1e8;
    uint256 public constant LIQUIDATION_DISCOUNT_BPS = 800;

    struct Position {
        uint256 collateral;
        uint256 debt;
    }

    IERC20 public immutable collateralToken;
    IERC20 public immutable debtToken;
    IPublicPriceFeed public immutable oracle;
    uint16 public immutable ltBps;

    mapping(address owner => Position) public positions;
    address[] public owners;
    mapping(address owner => bool) private _known;

    event Deposited(address indexed owner, uint256 amount);
    event Withdrawn(address indexed owner, uint256 amount);
    event Borrowed(address indexed owner, uint256 amount);
    event Repaid(address indexed owner, uint256 amount);
    event Liquidated(address indexed owner, address indexed liquidator, uint256 debtRepaid, uint256 collateralSeized);

    error InvalidLiquidationThreshold();
    error Unhealthy(address owner);
    error Healthy(address owner);
    error Exceeds(uint256 requested, uint256 available);

    constructor(IERC20 collateralToken_, IERC20 debtToken_, IPublicPriceFeed oracle_, uint16 ltBps_) {
        if (ltBps_ == 0 || ltBps_ > BPS) revert InvalidLiquidationThreshold();
        collateralToken = collateralToken_;
        debtToken = debtToken_;
        oracle = oracle_;
        ltBps = ltBps_;
    }

    function deposit(uint256 amount) external {
        if (!_known[msg.sender]) {
            _known[msg.sender] = true;
            owners.push(msg.sender);
        }
        collateralToken.safeTransferFrom(msg.sender, address(this), amount);
        positions[msg.sender].collateral += amount;
        emit Deposited(msg.sender, amount);
    }

    function withdraw(uint256 amount) external {
        Position storage pos = positions[msg.sender];
        if (amount > pos.collateral) revert Exceeds(amount, pos.collateral);
        pos.collateral -= amount;
        if (!isHealthy(msg.sender)) revert Unhealthy(msg.sender);
        collateralToken.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    function borrow(uint256 amount) external {
        positions[msg.sender].debt += amount;
        if (!isHealthy(msg.sender)) revert Unhealthy(msg.sender);
        debtToken.safeTransfer(msg.sender, amount);
        emit Borrowed(msg.sender, amount);
    }

    function repay(uint256 amount) external {
        Position storage pos = positions[msg.sender];
        if (amount > pos.debt) amount = pos.debt;
        debtToken.safeTransferFrom(msg.sender, address(this), amount);
        pos.debt -= amount;
        emit Repaid(msg.sender, amount);
    }

    /// @notice Anyone repays an unhealthy position's full debt and takes debt * 108% in collateral (capped).
    function liquidate(address owner) external {
        if (isHealthy(owner)) revert Healthy(owner);
        Position storage pos = positions[owner];
        uint256 debt = pos.debt;
        uint256 seized = (debt * (BPS + LIQUIDATION_DISCOUNT_BPS) * PRICE_SCALE) / (oracle.price() * BPS);
        if (seized > pos.collateral) seized = pos.collateral;

        debtToken.safeTransferFrom(msg.sender, address(this), debt);
        pos.debt = 0;
        pos.collateral -= seized;
        collateralToken.safeTransfer(msg.sender, seized);
        emit Liquidated(owner, msg.sender, debt, seized);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Everything a hunter needs, in the clear
    // ---------------------------------------------------------------------------------------------------------------

    function ownerCount() external view returns (uint256) {
        return owners.length;
    }

    function isHealthy(address owner) public view returns (bool) {
        Position storage pos = positions[owner];
        return pos.collateral * oracle.price() * ltBps >= pos.debt * BPS * PRICE_SCALE;
    }

    /// @notice Price (8 decimals) below which the position becomes liquidatable. 0 if it has no debt.
    function liquidationPrice(address owner) external view returns (uint256) {
        Position storage pos = positions[owner];
        if (pos.debt == 0) return 0;
        if (pos.collateral == 0) return type(uint256).max;
        // healthy <=> C * P * LT >= D * BPS * PRICE_SCALE  <=>  P >= D * BPS * PRICE_SCALE / (C * LT)
        return (pos.debt * BPS * PRICE_SCALE + pos.collateral * ltBps - 1) / (pos.collateral * ltBps);
    }
}
