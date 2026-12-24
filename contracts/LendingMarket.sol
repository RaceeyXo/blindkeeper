// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, euint128, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {FHESafeMath} from "@openzeppelin/confidential-contracts/utils/FHESafeMath.sol";

interface IPriceFeed {
    function price() external view returns (uint256);
}

/// @title LendingMarket
/// @notice Confidential lending: collateral in cBNB, debt in cUSD, both ERC-7984 (`euint64`, 6 decimals). Every
///         position's collateral and debt stay encrypted. Health is checked under encryption and nothing is ever
///         decrypted by this contract.
/// @dev    healthy  <=>  C * P * LT  >=  D * BPS * PRICE_SCALE
///         The right-hand side is kept up to date as `debtScaled` (euint128) on every debt change, so a sweep needs
///         one 128-bit multiplication per position instead of two (docs/DECISIONS.md, D-007/D-010).
///
///         ERC-7984 transfers move zero instead of reverting. Every state change is applied with the amount the token
///         reports as actually transferred, never with the amount requested.
///
///         Failure is silent by design: a borrow or withdraw that would leave the position unhealthy (or exceed the
///         balance or liquidity) moves zero. A revert would leak the position's health.
///
///         Users must call `setOperator(market, until)` on cBNB (for deposit) and cUSD (for repay) first.
contract LendingMarket is ZamaBscConfig, Ownable {
    uint256 public constant BPS = 10_000;
    uint256 public constant PRICE_SCALE = 1e8;
    /// @notice D * DEBT_SCALE is compared with C * P * LT.
    uint128 public constant DEBT_SCALE = uint128(BPS * PRICE_SCALE);
    /// @notice Largest liquidation discount the auction may grant (15%).
    uint16 public constant MAX_DISCOUNT_BPS = 1500;

    struct Position {
        address owner;
        euint64 collateral;
        euint64 debt;
        /// @dev debt * DEBT_SCALE, kept in step with `debt`.
        euint128 debtScaled;
        /// @dev Block of the last change. A sweep result older than this is stale.
        uint64 lastUpdateBlock;
        bool flagged;
    }

    IERC7984 public immutable collateralToken; // cBNB
    IERC7984 public immutable debtToken; // cUSD
    IPriceFeed public immutable oracle;
    /// @notice Liquidation threshold in basis points.
    uint16 public immutable ltBps;

    address public blindSweep;
    address public auction;

    Position[] private _positions;
    /// @notice Position id + 1 (0 = none).
    mapping(address owner => uint256 idPlusOne) private _idOf;

    event PositionOpened(uint256 indexed id, address indexed owner);
    /// @notice Emitted on every change. Says THAT the position changed, never by how much.
    event PositionUpdated(uint256 indexed id, uint8 indexed action);
    event PositionFlagged(uint256 indexed id, uint256 sweepBlock);
    event PositionUnflagged(uint256 indexed id);
    event PositionLiquidated(uint256 indexed id, address indexed liquidator, uint16 discountBps);
    event BlindSweepSet(address blindSweep);
    event AuctionSet(address auction);

    uint8 internal constant ACTION_DEPOSIT = 1;
    uint8 internal constant ACTION_WITHDRAW = 2;
    uint8 internal constant ACTION_BORROW = 3;
    uint8 internal constant ACTION_REPAY = 4;

    error InvalidLiquidationThreshold();
    error AlreadySet();
    error NotBlindSweep();
    error NotAuction();
    error NoPosition(address owner);
    error UnknownPosition(uint256 id);
    error PositionIsFlagged(uint256 id);
    error PositionNotFlagged(uint256 id);
    error PriceTooLarge(uint256 price);
    error DiscountTooLarge(uint16 discountBps);

    constructor(
        address initialOwner,
        IERC7984 collateralToken_,
        IERC7984 debtToken_,
        IPriceFeed oracle_,
        uint16 ltBps_
    ) Ownable(initialOwner) {
        if (ltBps_ == 0 || ltBps_ > BPS) revert InvalidLiquidationThreshold();
        collateralToken = collateralToken_;
        debtToken = debtToken_;
        oracle = oracle_;
        ltBps = ltBps_;
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Wiring (once)
    // ---------------------------------------------------------------------------------------------------------------

    /// @notice Must be set before the first position is opened: every position grants BlindSweep read access on its
    ///         health inputs at write time.
    function setBlindSweep(address blindSweep_) external onlyOwner {
        if (blindSweep != address(0)) revert AlreadySet();
        blindSweep = blindSweep_;
        emit BlindSweepSet(blindSweep_);
    }

    function setAuction(address auction_) external onlyOwner {
        if (auction != address(0)) revert AlreadySet();
        auction = auction_;
        emit AuctionSet(auction_);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // User operations
    // ---------------------------------------------------------------------------------------------------------------

    /// @notice Deposits cBNB collateral. Opens the caller's position on first use. Allowed while flagged, so an owner
    ///         can cure the position before it is liquidated (`liquidate` re-checks health).
    function deposit(externalEuint64 encAmount, bytes calldata inputProof) external {
        uint256 id = _idOf[msg.sender] == 0 ? _open(msg.sender) : _idOf[msg.sender] - 1;
        Position storage pos = _get(id);

        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        FHE.allowTransient(amount, address(collateralToken));
        euint64 received = collateralToken.confidentialTransferFrom(msg.sender, address(this), amount);

        // Gate on what actually arrived. C + received <= total supply < 2^64.
        pos.collateral = FHE.add(pos.collateral, received);
        _touch(id, pos, ACTION_DEPOSIT);
    }

    /// @notice Withdraws collateral if the position stays healthy. Otherwise moves zero.
    function withdraw(externalEuint64 encAmount, bytes calldata inputProof) external {
        uint256 id = _myId();
        Position storage pos = _live(id);

        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        (ebool enough, euint64 remaining) = FHESafeMath.tryDecrease(pos.collateral, amount);
        ebool ok = FHE.and(enough, _isHealthy(remaining, pos.debtScaled, _priceTimesLt()));
        euint64 toSend = FHE.select(ok, amount, FHE.asEuint64(0));

        FHE.allowTransient(toSend, address(collateralToken));
        euint64 sent = collateralToken.confidentialTransfer(msg.sender, toSend);

        pos.collateral = FHE.sub(pos.collateral, sent); // sent <= toSend <= collateral
        _touch(id, pos, ACTION_WITHDRAW);
    }

    /// @notice Borrows cUSD if the position stays healthy and the market has liquidity. Otherwise moves zero.
    function borrow(externalEuint64 encAmount, bytes calldata inputProof) external {
        uint256 id = _myId();
        Position storage pos = _live(id);

        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        (ebool noOverflow, euint64 newDebt) = FHESafeMath.tryIncrease(pos.debt, amount);
        euint128 newDebtScaled = FHE.mul(FHE.asEuint128(newDebt), DEBT_SCALE);
        ebool ok = FHE.and(noOverflow, _isHealthy(pos.collateral, newDebtScaled, _priceTimesLt()));
        euint64 toSend = FHE.select(ok, amount, FHE.asEuint64(0));

        FHE.allowTransient(toSend, address(debtToken));
        euint64 sent = debtToken.confidentialTransfer(msg.sender, toSend);

        // Gate on what actually left: if liquidity was short, sent = 0 and the debt does not grow.
        pos.debt = FHE.add(pos.debt, sent); // sent <= toSend, and debt + toSend did not overflow when toSend > 0
        pos.debtScaled = FHE.mul(FHE.asEuint128(pos.debt), DEBT_SCALE);
        _touch(id, pos, ACTION_BORROW);
    }

    /// @notice Repays up to the outstanding debt in cUSD. Allowed while flagged, like `deposit`.
    function repay(externalEuint64 encAmount, bytes calldata inputProof) external {
        uint256 id = _myId();
        Position storage pos = _get(id);

        euint64 amount = FHE.min(FHE.fromExternal(encAmount, inputProof), pos.debt);
        FHE.allowTransient(amount, address(debtToken));
        euint64 received = debtToken.confidentialTransferFrom(msg.sender, address(this), amount);

        pos.debt = FHE.sub(pos.debt, received); // received <= amount <= debt
        pos.debtScaled = FHE.mul(FHE.asEuint128(pos.debt), DEBT_SCALE);
        _touch(id, pos, ACTION_REPAY);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // BlindSweep and auction hooks
    // ---------------------------------------------------------------------------------------------------------------

    /// @notice Called by BlindSweep with a verified pick. A flag is not a verdict: `liquidate` re-checks health, so a
    ///         position that changed after the sweep is flagged anyway and spared at settlement if it is healthy then.
    ///         (Ignoring "stale" results let an unhealthy borrower block its whole page with a zero deposit; D-023.)
    function flag(uint256 id, uint256 sweepBlock) external returns (bool) {
        if (msg.sender != blindSweep) revert NotBlindSweep();
        Position storage pos = _get(id);
        if (pos.flagged) return false;
        pos.flagged = true;
        emit PositionFlagged(id, sweepBlock);
        return true;
    }

    /// @notice Lets the auction release a flagged position it will not liquidate (e.g. it is healthy again).
    function unflag(uint256 id) external {
        if (msg.sender != auction) revert NotAuction();
        Position storage pos = _get(id);
        if (!pos.flagged) revert PositionNotFlagged(id);
        pos.flagged = false;
        pos.lastUpdateBlock = uint64(block.number);
        emit PositionUnflagged(id);
    }

    /// @notice Liquidates a flagged position. Auction only.
    /// @dev    Under encryption, and without decrypting anything:
    ///         0. re-check health at the current price: if the price recovered or the owner cured the position since it
    ///            was flagged, every amount below becomes zero and the owner loses nothing;
    ///         1. pull the full debt D in cUSD from `liquidator` (who must have made the market a cUSD operator);
    ///         2. `paid` = still unhealthy, and the debt actually arrived (ERC-7984 moves all or nothing);
    ///         3. collateral owed  x = min(C, D * (BPS + discount) * PRICE_SCALE / (P * BPS)), i.e. D plus the
    ///            discount, valued at the current oracle price;
    ///         4. release x to the liquidator only if `paid`; otherwise release zero and keep the debt.
    ///         Leftover collateral stays in the position for its owner. The position is unflagged either way: if
    ///         payment failed it is still unhealthy and the next sweep flags it again. Which of the three happened
    ///         (paid, unpaid, cured) is not revealed; `PositionLiquidated` only says the auction was executed.
    function liquidate(uint256 id, address liquidator, uint16 discountBps) external {
        if (msg.sender != auction) revert NotAuction();
        if (discountBps > MAX_DISCOUNT_BPS) revert DiscountTooLarge(discountBps);
        Position storage pos = _get(id);
        if (!pos.flagged) revert PositionNotFlagged(id);

        uint256 p = oracle.price();
        euint64 debt = pos.debt;

        // 0. Re-check health now. The flag may be stale: only BlindSweep's result at the sweep block is known.
        ebool unhealthy = FHE.not(_isHealthy(pos.collateral, pos.debtScaled, _priceTimesLt()));

        // 1-2. Pull the debt (zero if healthy again); gate everything on the transfer result.
        euint64 toPull = FHE.select(unhealthy, debt, FHE.asEuint64(0));
        FHE.allowTransient(toPull, address(debtToken));
        euint64 received = debtToken.confidentialTransferFrom(liquidator, address(this), toPull);
        ebool paid = FHE.and(unhealthy, FHE.eq(received, debt));

        // 3. D (< 2^64) * (BPS + discount) * PRICE_SCALE (< 2^41) < 2^105: no wrap.
        euint128 owed = FHE.div(
            FHE.mul(FHE.asEuint128(debt), uint128((BPS + discountBps) * PRICE_SCALE)),
            uint128(p * BPS)
        );
        euint128 capped = FHE.min(owed, FHE.asEuint128(pos.collateral));
        euint64 toSend = FHE.select(paid, FHE.asEuint64(capped), FHE.asEuint64(0));

        // 4. Release collateral, gated again on what the token reports as sent.
        FHE.allowTransient(toSend, address(collateralToken));
        euint64 sent = collateralToken.confidentialTransfer(liquidator, toSend);

        pos.collateral = FHE.sub(pos.collateral, sent); // sent <= toSend <= collateral
        pos.debt = FHE.select(paid, FHE.asEuint64(0), debt);
        pos.debtScaled = FHE.select(paid, FHE.asEuint128(0), pos.debtScaled);
        pos.flagged = false;
        _touch(id, pos, 0);
        emit PositionLiquidated(id, liquidator, discountBps);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------------------------

    function positionCount() external view returns (uint256) {
        return _positions.length;
    }

    function positionIdOf(address owner) external view returns (uint256) {
        if (_idOf[owner] == 0) revert NoPosition(owner);
        return _idOf[owner] - 1;
    }

    /// @notice Public metadata of a position. Amounts are handles: only the owner (and BlindSweep, for the health
    ///         inputs) may use them.
    function positionInfo(
        uint256 id
    )
        external
        view
        returns (address owner, euint64 collateral, euint64 debt, uint64 lastUpdateBlock, bool flagged)
    {
        Position storage pos = _get(id);
        return (pos.owner, pos.collateral, pos.debt, pos.lastUpdateBlock, pos.flagged);
    }

    /// @notice What BlindSweep needs per position: C, D * DEBT_SCALE, and the (public) flagged bit.
    function healthInputs(uint256 id) external view returns (euint64 collateral, euint128 debtScaled, bool flagged) {
        Position storage pos = _get(id);
        return (pos.collateral, pos.debtScaled, pos.flagged);
    }

    /// @notice P * LT for the current price. Reverts if it does not fit in 64 bits (keeps C * k < 2^128).
    function priceTimesLt() external view returns (uint256) {
        return _priceTimesLt();
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------------------------

    function _open(address owner) private returns (uint256 id) {
        id = _positions.length;
        _positions.push();
        Position storage pos = _positions[id];
        pos.owner = owner;
        pos.collateral = FHE.asEuint64(0);
        pos.debt = FHE.asEuint64(0);
        pos.debtScaled = FHE.asEuint128(0);
        _idOf[owner] = id + 1;
        emit PositionOpened(id, owner);
    }

    function _myId() private view returns (uint256) {
        uint256 idPlusOne = _idOf[msg.sender];
        if (idPlusOne == 0) revert NoPosition(msg.sender);
        return idPlusOne - 1;
    }

    function _get(uint256 id) private view returns (Position storage) {
        if (id >= _positions.length) revert UnknownPosition(id);
        return _positions[id];
    }

    function _live(uint256 id) private view returns (Position storage pos) {
        pos = _get(id);
        if (pos.flagged) revert PositionIsFlagged(id);
    }

    /// @dev Re-grants ACL on the current handles and marks the position as changed.
    function _touch(uint256 id, Position storage pos, uint8 action) private {
        FHE.allowThis(pos.collateral);
        FHE.allowThis(pos.debt);
        FHE.allowThis(pos.debtScaled);
        FHE.allow(pos.collateral, pos.owner);
        FHE.allow(pos.debt, pos.owner);
        if (blindSweep != address(0)) {
            FHE.allow(pos.collateral, blindSweep);
            FHE.allow(pos.debtScaled, blindSweep);
        }
        pos.lastUpdateBlock = uint64(block.number);
        if (action != 0) emit PositionUpdated(id, action);
    }

    function _priceTimesLt() internal view returns (uint256 k) {
        uint256 p = oracle.price();
        k = p * ltBps;
        if (k > type(uint64).max) revert PriceTooLarge(p);
    }

    /// @dev C * k >= debtScaled, in euint128. C < 2^64 and k < 2^64, so no wrap.
    function _isHealthy(euint64 collateral, euint128 debtScaled, uint256 k) internal returns (ebool) {
        return FHE.ge(FHE.mul(FHE.asEuint128(collateral), uint128(k)), debtScaled);
    }
}
