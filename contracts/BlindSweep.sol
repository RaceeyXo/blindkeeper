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
///         decryptable: `pick`, the offset of the lowest-indexed unhealthy, not-yet-flagged position in the window,
///         or NONE.
///         Anyone (a keeper) may sweep and finalize.
/// @dev    Flow: sweep(page) -> relayer public decryption of pick -> finalize(requestId, cleartext, proof).
///         finalize checks the KMS signature on chain, then flags the position in the market, unless the position
///         changed at or after the sweep block (stale result).
///
///         Per position: mul(euint128, scalar) + lt(euint128) + select(euint8) = 966,000 HCU, so 20 positions fit
///         under the 20,000,000 HCU per-transaction cap (docs/DECISIONS.md, D-010).
contract BlindSweep is ZamaBscConfig {
    uint8 public constant NONE = type(uint8).max;
    /// @notice Largest window per sweep, set by the per-transaction HCU cap.
    uint8 public constant MAX_BATCH = 20;
    /// @notice Sweeps cover whole, fixed pages of the book. If callers could choose the window, a window of one
    ///         position, or two windows that differ by one, would reveal the health of a named borrower.
    uint8 public constant PAGE_SIZE = 10;

    struct Request {
        uint64 start;
        uint8 count;
        uint64 sweepBlock;
        bool finalized;
        euint8 pick;
    }

    ISweepableMarket public immutable market;
    Request[] private _requests;

    event SweepRequested(uint256 indexed requestId, uint256 start, uint256 count, bytes32 pickHandle);
    /// @param flagged True if the market flagged the position; false for NONE or a stale result.
    event SweepFinalized(uint256 indexed requestId, uint8 pick, uint256 positionId, bool flagged);

    error UnknownPage(uint256 page, uint256 pages);
    error UnknownRequest(uint256 requestId);
    error AlreadyFinalized(uint256 requestId);
    error PickOutOfRange(uint256 pick, uint256 count);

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

    /// @notice Sweeps one page. Anyone may call.
    function sweep(uint256 page) external returns (uint256 requestId) {
        (uint256 start, uint256 count) = pageWindow(page);

        uint128 k = uint128(market.priceTimesLt()); // market guarantees k <= 2^64 - 1

        euint8 pick = FHE.asEuint8(NONE);
        for (uint256 j = count; j > 0; ) {
            unchecked {
                --j;
            }
            (euint64 c, euint128 debtScaled, bool flagged) = market.healthInputs(start + j);
            // A flagged position is already awaiting liquidation (public fact). Skipping it keeps it from masking
            // the next unhealthy position in the window.
            if (flagged) continue;
            ebool unhealthy = FHE.lt(FHE.mul(FHE.asEuint128(c), k), debtScaled);
            pick = FHE.select(unhealthy, FHE.asEuint8(uint8(j)), pick); // j < count <= 20
        }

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
        emit SweepRequested(requestId, start, count, FHE.toBytes32(pick));
    }

    /// @notice Verifies the KMS-signed cleartext of a request's pick and acts on it.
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
