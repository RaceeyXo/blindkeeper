// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint16, eaddress, externalEuint16} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface ILiquidatableMarket {
    function MAX_DISCOUNT_BPS() external view returns (uint16);
    function positionInfo(
        uint256 id
    ) external view returns (address owner, bytes32 collateral, bytes32 debt, uint64 lastUpdateBlock, bool flagged);
    function liquidate(uint256 id, address liquidator, uint16 discountBps) external;
}

/// @title SealedAuction
/// @notice Sealed-bid liquidation auction for positions BlindSweep has flagged. Liquidators post a public bond and
///         bid an encrypted discount (bps). The lowest discount wins; ties go to the earliest bid. Only the winning
///         discount (`minBid`) and the `winner` are ever made publicly decryptable. Losing bids never are.
/// @dev    Lifecycle per flagged position:
///           open -> bid* -> close -> (bids? finalizeClose -> settle by winner : fallback) -> Settled
///         - No bids: anyone may liquidate at the fixed FALLBACK_DISCOUNT_BPS (8%).
///         - Winner misses the settle window: their bond is forfeited and anyone may liquidate at the fallback
///           discount.
///         Value moves inside `LendingMarket.liquidate`, gated under encryption on the liquidator's cUSD payment.
///         Settlers must have made the market a cUSD operator and hold enough cUSD for the (encrypted) debt; if they
///         do not, nothing moves and the next sweep re-flags the position.
contract SealedAuction is ZamaBscConfig, Ownable, ReentrancyGuard {
    uint16 public constant FALLBACK_DISCOUNT_BPS = 800;

    enum State {
        None,
        Bidding,
        Revealing,
        Won,
        Fallback,
        Settled
    }

    struct Auction {
        uint256 positionId;
        uint64 biddingEndsAt;
        uint64 settleBy;
        uint32 bidCount;
        State state;
        euint16 minBid;
        eaddress winner;
        address clearWinner;
        uint16 clearDiscount;
        bool winnerForfeited;
    }

    ILiquidatableMarket public immutable market;
    uint16 public immutable maxDiscountBps;
    uint64 public immutable biddingPeriod;
    uint64 public immutable settleWindow;
    uint256 public immutable bond;

    Auction[] private _auctions;
    /// @notice Auction id + 1 of the open auction for a position (0 = none).
    mapping(uint256 positionId => uint256 auctionIdPlusOne) public activeAuctionOf;
    mapping(uint256 auctionId => mapping(address bidder => uint256 amount)) public bondOf;
    uint256 public forfeitedBonds;

    event AuctionOpened(uint256 indexed auctionId, uint256 indexed positionId, uint64 biddingEndsAt);
    event BidPlaced(uint256 indexed auctionId, address indexed bidder);
    event AuctionClosed(uint256 indexed auctionId, uint32 bidCount, bytes32 minBidHandle, bytes32 winnerHandle);
    event AuctionWon(uint256 indexed auctionId, address indexed winner, uint16 discountBps, uint64 settleBy);
    event AuctionSettled(uint256 indexed auctionId, address indexed liquidator, uint16 discountBps, bool fallbackPath);
    event BondWithdrawn(uint256 indexed auctionId, address indexed bidder, uint256 amount);

    error NotFlagged(uint256 positionId);
    error AuctionActive(uint256 positionId, uint256 auctionId);
    error UnknownAuction(uint256 auctionId);
    error WrongState(uint256 auctionId, State state);
    error BiddingOver(uint256 auctionId);
    error BiddingNotOver(uint256 auctionId);
    error WrongBond(uint256 sent, uint256 required);
    error AlreadyBid(uint256 auctionId, address bidder);
    error NotWinner(address caller, address winner);
    error SettleWindowOver(uint256 auctionId);
    error SettleWindowOpen(uint256 auctionId);
    error NoBond(uint256 auctionId, address bidder);
    error BondLocked(uint256 auctionId, address bidder);
    error TransferFailed();

    constructor(
        address initialOwner,
        ILiquidatableMarket market_,
        uint64 biddingPeriod_,
        uint64 settleWindow_,
        uint256 bond_
    ) Ownable(initialOwner) {
        market = market_;
        maxDiscountBps = market_.MAX_DISCOUNT_BPS();
        biddingPeriod = biddingPeriod_;
        settleWindow = settleWindow_;
        bond = bond_;
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Auction flow
    // ---------------------------------------------------------------------------------------------------------------

    /// @notice Opens an auction for a flagged position. Anyone may call.
    function open(uint256 positionId) external returns (uint256 auctionId) {
        (, , , , bool flagged) = market.positionInfo(positionId);
        if (!flagged) revert NotFlagged(positionId);
        uint256 active = activeAuctionOf[positionId];
        if (active != 0) revert AuctionActive(positionId, active - 1);

        auctionId = _auctions.length;
        _auctions.push();
        Auction storage a = _auctions[auctionId];
        a.positionId = positionId;
        a.biddingEndsAt = uint64(block.timestamp) + biddingPeriod;
        a.state = State.Bidding;
        activeAuctionOf[positionId] = auctionId + 1;
        emit AuctionOpened(auctionId, positionId, a.biddingEndsAt);
    }

    /// @notice Places a sealed bid: the discount (bps) the bidder asks for. Bids above the market's maximum are
    ///         clamped to it. One bid per address, with a public bond of exactly `bond`.
    function bid(uint256 auctionId, externalEuint16 encDiscount, bytes calldata inputProof) external payable {
        Auction storage a = _get(auctionId);
        if (a.state != State.Bidding) revert WrongState(auctionId, a.state);
        if (block.timestamp >= a.biddingEndsAt) revert BiddingOver(auctionId);
        if (msg.value != bond) revert WrongBond(msg.value, bond);
        if (bondOf[auctionId][msg.sender] != 0) revert AlreadyBid(auctionId, msg.sender);
        bondOf[auctionId][msg.sender] = msg.value;

        euint16 discount = FHE.min(FHE.fromExternal(encDiscount, inputProof), maxDiscountBps);
        eaddress bidder = FHE.asEaddress(msg.sender);

        if (a.bidCount == 0) {
            a.minBid = discount;
            a.winner = bidder;
        } else {
            // Strictly lower wins, so ties go to the earlier bid.
            ebool lower = FHE.lt(discount, a.minBid);
            a.minBid = FHE.select(lower, discount, a.minBid);
            a.winner = FHE.select(lower, bidder, a.winner);
        }
        a.bidCount += 1;
        FHE.allowThis(a.minBid);
        FHE.allowThis(a.winner);
        emit BidPlaced(auctionId, msg.sender);
    }

    /// @notice Ends bidding. With bids, makes `minBid` and `winner` (and nothing else) publicly decryptable.
    ///         Without bids, the auction goes straight to the fallback path.
    function close(uint256 auctionId) external {
        Auction storage a = _get(auctionId);
        if (a.state != State.Bidding) revert WrongState(auctionId, a.state);
        if (block.timestamp < a.biddingEndsAt) revert BiddingNotOver(auctionId);

        if (a.bidCount == 0) {
            a.state = State.Fallback;
            emit AuctionClosed(auctionId, 0, bytes32(0), bytes32(0));
            return;
        }
        FHE.makePubliclyDecryptable(a.minBid);
        FHE.makePubliclyDecryptable(a.winner);
        a.state = State.Revealing;
        emit AuctionClosed(auctionId, a.bidCount, FHE.toBytes32(a.minBid), FHE.toBytes32(a.winner));
    }

    /// @notice Verifies the KMS-signed cleartexts of (minBid, winner), in that order, and opens the settle window.
    function finalizeClose(
        uint256 auctionId,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external {
        Auction storage a = _get(auctionId);
        if (a.state != State.Revealing) revert WrongState(auctionId, a.state);

        bytes32[] memory handles = new bytes32[](2);
        handles[0] = FHE.toBytes32(a.minBid);
        handles[1] = FHE.toBytes32(a.winner);
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);

        (uint256 discount, address winner) = abi.decode(abiEncodedCleartexts, (uint256, address));
        a.clearDiscount = uint16(discount); // <= maxDiscountBps by construction
        a.clearWinner = winner;
        a.settleBy = uint64(block.timestamp) + settleWindow;
        a.state = State.Won;
        emit AuctionWon(auctionId, winner, a.clearDiscount, a.settleBy);
    }

    /// @notice The winner liquidates at their winning discount, within the settle window.
    function settle(uint256 auctionId) external nonReentrant {
        Auction storage a = _get(auctionId);
        if (a.state != State.Won) revert WrongState(auctionId, a.state);
        if (msg.sender != a.clearWinner) revert NotWinner(msg.sender, a.clearWinner);
        if (block.timestamp > a.settleBy) revert SettleWindowOver(auctionId);
        _settle(auctionId, a, msg.sender, a.clearDiscount, false);
    }

    /// @notice Liquidates at the fixed fallback discount when nobody bid, or when the winner missed the settle
    ///         window (their bond is then forfeited). Anyone may call.
    function settleFallback(uint256 auctionId) external nonReentrant {
        Auction storage a = _get(auctionId);
        if (a.state == State.Won) {
            if (block.timestamp <= a.settleBy) revert SettleWindowOpen(auctionId);
            a.winnerForfeited = true;
            forfeitedBonds += bondOf[auctionId][a.clearWinner];
            bondOf[auctionId][a.clearWinner] = 0;
        } else if (a.state != State.Fallback) {
            revert WrongState(auctionId, a.state);
        }
        _settle(auctionId, a, msg.sender, FALLBACK_DISCOUNT_BPS, true);
    }

    /// @notice Returns a bond. Losers: once the winner is known (or the auction settled). Winner: once settled.
    function withdrawBond(uint256 auctionId) external nonReentrant {
        Auction storage a = _get(auctionId);
        uint256 amount = bondOf[auctionId][msg.sender];
        if (amount == 0) revert NoBond(auctionId, msg.sender);
        bool winnerKnown = a.state == State.Won || a.state == State.Settled;
        bool isWinner = msg.sender == a.clearWinner;
        if (!winnerKnown || (isWinner && a.state != State.Settled)) revert BondLocked(auctionId, msg.sender);

        bondOf[auctionId][msg.sender] = 0;
        (bool ok, ) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit BondWithdrawn(auctionId, msg.sender, amount);
    }

    /// @notice Sends forfeited bonds to the owner (protocol treasury).
    function withdrawForfeited(address to) external onlyOwner nonReentrant {
        uint256 amount = forfeitedBonds;
        forfeitedBonds = 0;
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------------------------

    function auctionCount() external view returns (uint256) {
        return _auctions.length;
    }

    function auction(
        uint256 auctionId
    )
        external
        view
        returns (
            uint256 positionId,
            State state,
            uint64 biddingEndsAt,
            uint64 settleBy,
            uint32 bidCount,
            address winner,
            uint16 discountBps,
            euint16 minBidHandle,
            eaddress winnerHandle
        )
    {
        Auction storage a = _get(auctionId);
        return (
            a.positionId,
            a.state,
            a.biddingEndsAt,
            a.settleBy,
            a.bidCount,
            a.clearWinner,
            a.clearDiscount,
            a.minBid,
            a.winner
        );
    }

    // ---------------------------------------------------------------------------------------------------------------

    function _get(uint256 auctionId) private view returns (Auction storage) {
        if (auctionId >= _auctions.length) revert UnknownAuction(auctionId);
        return _auctions[auctionId];
    }

    function _settle(uint256 auctionId, Auction storage a, address liquidator, uint16 discount, bool fallbackPath) private {
        a.state = State.Settled;
        activeAuctionOf[a.positionId] = 0;
        market.liquidate(a.positionId, liquidator, discount);
        emit AuctionSettled(auctionId, liquidator, discount, fallbackPath);
    }
}
