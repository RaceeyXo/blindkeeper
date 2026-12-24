// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint8, euint64, euint128} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

interface ISweepableMarket {
    function positionCount() external view returns (uint256);
    function priceTimesLt() external view returns (uint256);
    function healthInputs(uint256 id) external view returns (euint64 collateral, euint128 debtScaled, bool flagged);
    function flag(uint256 id, uint256 sweepBlock) external returns (bool);
}

/// @title BlindSweep
/// @notice Checks the health of a page of positions under encryption and makes exactly one value publicly
///         decryptable: `pick`, the offset of one unhealthy, not-yet-flagged position in the page, or NONE.
///         Anyone (a keeper) may sweep and finalize.
/// @dev    Flow: sweep(page) -> relayer public decryption of pick -> finalize(requestId, cleartext, proof).
///         finalize checks the KMS signature on chain, then flags the position in the market.
///
///         Which unhealthy position is picked: the first one at or after an encrypted random offset, wrapping around
///         (D-023). With a fixed "lowest index" rule, pick = j would prove positions 0..j-1 healthy, so anyone could
///         read the first borrower of a page by sweeping without finalizing.
///
///         A page has at most one open request, and it never expires: the next sweep of the page waits until someone
///         finalizes it. So a pick that anyone decrypts becomes a public flag; it cannot be read and dropped (D-023).
///
///         Per position: mul(euint128, scalar) + lt(euint128) + select(euint8) = 966,000 HCU. The random offset adds
///         a fixed ~1M (4 random bits, a 16-leaf select tree, one eq and one select), so the largest page (19) stays
///         under the 20,000,000 HCU per-transaction cap (docs/DECISIONS.md, D-010, D-021, D-023).
contract BlindSweep is ZamaBscConfig {
    uint8 public constant NONE = type(uint8).max;
    /// @notice Largest window per sweep, set by the per-transaction HCU cap.
    uint8 public constant MAX_BATCH = 20;
    /// @notice Sweeps cover whole, fixed pages of the book. If callers could choose the window, a window of one
    ///         position, or two windows that differ by one, would reveal the health of a named borrower.
    uint8 public constant PAGE_SIZE = 10;
    /// @notice Random offsets are drawn from [0, 16) (4 encrypted random bits), reduced mod the page size.
    uint8 private constant OFFSET_BITS = 4;

    struct Request {
        uint64 start;
        uint8 count;
        uint64 sweepBlock;
        bool finalized;
        euint8 pick;
    }

    ISweepableMarket public immutable market;
    Request[] private _requests;
    /// @notice requestId + 1 of the latest request for a page (0 = none).
    mapping(uint256 page => uint256) private _latest;

    event SweepRequested(uint256 indexed requestId, uint256 start, uint256 count, bytes32 pickHandle);
    /// @param flagged True if the market flagged the position; false for NONE.
    event SweepFinalized(uint256 indexed requestId, uint8 pick, uint256 positionId, bool flagged);

    error UnknownPage(uint256 page, uint256 pages);
    error UnknownRequest(uint256 requestId);
    error AlreadyFinalized(uint256 requestId);
    error PickOutOfRange(uint256 pick, uint256 count);
    error PageBusy(uint256 page, uint256 openRequestId);

    constructor(ISweepableMarket market_) {
        market = market_;
    }

    /// @notice Number of pages. The last page absorbs a short remainder, so it holds 10 to 19 positions, and every page
    ///         holds at least PAGE_SIZE unless the whole book is smaller than that.
    function pageCount() public view returns (uint256) {
        uint256 n = market.positionCount();
        return n == 0 ? 0 : n < PAGE_SIZE ? 1 : n / PAGE_SIZE;
    }

    /// @notice The window [start, start + count) of a page.
    function pageWindow(uint256 page) public view returns (uint256 start, uint256 count) {
        uint256 pages = pageCount();
        if (page >= pages) revert UnknownPage(page, pages);
        start = page * PAGE_SIZE;
        count = page == pages - 1 ? market.positionCount() - start : PAGE_SIZE;
    }

    /// @notice The page's unfinalized request, if any. Keepers finalize it (whoever swept) before sweeping again.
    function openRequest(uint256 page) public view returns (bool open, uint256 requestId) {
        uint256 latest = _latest[page];
        if (latest == 0) return (false, 0);
        requestId = latest - 1;
        open = !_requests[requestId].finalized;
    }

    /// @notice Sweeps one page. Anyone may call, once the page's previous request is finalized.
    function sweep(uint256 page) external returns (uint256 requestId) {
        (uint256 start, uint256 count) = pageWindow(page);
        (bool open, uint256 openId) = openRequest(page);
        if (open) revert PageBusy(page, openId);

        uint128 k = uint128(market.priceTimesLt()); // market guarantees k <= 2^64 - 1

        // after[j] = lowest unhealthy, unflagged offset in [j, count), or NONE.
        euint8[] memory after_ = new euint8[](count);
        euint8 pick = FHE.asEuint8(NONE);
        for (uint256 j = count; j > 0; ) {
            unchecked {
                --j;
            }
            (euint64 c, euint128 debtScaled, bool flagged) = market.healthInputs(start + j);
            // A flagged position is already awaiting liquidation (public fact). Skipping it keeps it from masking
            // the next unhealthy position in the page.
            if (!flagged) {
                ebool unhealthy = FHE.lt(FHE.mul(FHE.asEuint128(c), k), debtScaled);
                pick = FHE.select(unhealthy, FHE.asEuint8(uint8(j)), pick); // j < count <= 19
            }
            after_[j] = pick;
        }

        // Encrypted random offset r in [0, 16), reduced mod count in plaintext leaf placement: fromOffset = after[r].
        euint8[] memory level = new euint8[](1 << OFFSET_BITS);
        for (uint256 i = 0; i < level.length; i++) level[i] = after_[i % count];
        for (uint256 b = 0; b < OFFSET_BITS; b++) {
            ebool bit = FHE.randEbool();
            uint256 half = level.length / 2;
            euint8[] memory next = new euint8[](half);
            for (uint256 i = 0; i < half; i++) {
                euint8 lo = level[2 * i];
                euint8 hi = level[2 * i + 1];
                // Same handle on both sides: no select needed (saves HCU on small pages).
                next[i] = euint8.unwrap(lo) == euint8.unwrap(hi) ? lo : FHE.select(bit, hi, lo);
            }
            level = next;
        }
        euint8 fromOffset = level[0];
        // Nothing unhealthy at or after the offset: wrap around to the lowest one (after[0]).
        pick = FHE.select(FHE.eq(fromOffset, NONE), after_[0], fromOffset);

        FHE.allowThis(pick);
        FHE.makePubliclyDecryptable(pick);

        requestId = _requests.length;
        _requests.push(
            Request({
                start: uint64(start),
                count: uint8(count),
                sweepBlock: uint64(block.number),
                finalized: false,
                pick: pick
            })
        );
        _latest[page] = requestId + 1;
        emit SweepRequested(requestId, start, count, FHE.toBytes32(pick));
    }

    /// @notice Verifies the KMS-signed cleartext of a request's pick and acts on it. Anyone may call, so a sweep
    ///         that someone decrypts but does not finalize is finalized by the keeper and still flags. A result may be
    ///         old by then; that is safe because liquidate re-checks health (D-022, D-023).
    function finalize(
        uint256 requestId,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external returns (bool flagged) {
        if (requestId >= _requests.length) revert UnknownRequest(requestId);
        Request storage req = _requests[requestId];
        if (req.finalized) revert AlreadyFinalized(requestId);

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(req.pick);
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);

        uint256 pick = abi.decode(abiEncodedCleartexts, (uint256));
        req.finalized = true;

        uint256 positionId = type(uint256).max;
        if (pick != NONE) {
            if (pick >= req.count) revert PickOutOfRange(pick, req.count);
            positionId = req.start + pick;
            flagged = market.flag(positionId, req.sweepBlock);
        }
        emit SweepFinalized(requestId, uint8(pick), positionId, flagged);
    }

    function requestCount() external view returns (uint256) {
        return _requests.length;
    }

    function request(
        uint256 requestId
    ) external view returns (uint256 start, uint256 count, uint256 sweepBlock, bool finalized, euint8 pick) {
        if (requestId >= _requests.length) revert UnknownRequest(requestId);
        Request storage r = _requests[requestId];
        return (r.start, r.count, r.sweepBlock, r.finalized, r.pick);
    }
}
