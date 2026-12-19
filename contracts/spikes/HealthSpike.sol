// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint8, euint64, euint128, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

interface IPriceOracle {
    function price() external view returns (uint256);
}

/// @title HealthSpike (Phase 1 spike for BlindSweep)
/// @notice Stores encrypted positions (collateral C in cBNB units, debt D in cUSD units, both 6 decimals) and sweeps a
///         batch under encryption. The only value made publicly decryptable is `pick`: the lowest index of an
///         unhealthy position in the batch, or NONE.
/// @dev    unhealthy_i  <=>  C_i * P * LT  <  D_i * BPS * PRICE_SCALE
///         where P is the oracle price (8 decimals) and LT the liquidation threshold in basis points.
///         The products are computed in euint128 (see docs/DECISIONS.md, D-002).
///         Spike only: anyone may open positions and sweep. No tokens move.
contract HealthSpike is ZamaBscConfig {
    /// @notice Hard-coded batch size used by `sweep()`.
    uint8 public constant BATCH_SIZE = 4;
    /// @notice Value of `pick` when no position in the batch is unhealthy.
    uint8 public constant NONE = type(uint8).max;
    /// @notice Largest batch `sweepRange` accepts. Indices must stay below NONE.
    uint8 public constant MAX_BATCH = NONE;
    uint256 public constant BPS = 10_000;
    /// @notice Oracle price scale: 8 decimals.
    uint256 public constant PRICE_SCALE = 1e8;

    struct Position {
        euint64 collateral;
        euint64 debt;
    }

    IPriceOracle public immutable oracle;
    /// @notice Liquidation threshold in basis points (e.g. 8000 = 80%).
    uint16 public immutable ltBps;

    Position[] private _positions;

    /// @notice Handle of the last sweep's `pick`. Publicly decryptable.
    euint8 public lastPick;
    /// @notice True between a sweep and its verified finalization.
    bool public pickPending;
    /// @notice Cleartext of the last finalized pick (NONE if no sweep was finalized yet).
    uint8 public lastPickClear = NONE;

    event PositionOpened(uint256 indexed id, address indexed owner);
    event SweepRequested(uint256 indexed start, uint256 count, bytes32 pickHandle);
    event SweepFinalized(bytes32 indexed pickHandle, uint8 pick);

    error InvalidLiquidationThreshold();
    error PriceTooLarge(uint256 price);
    error BadBatch(uint256 start, uint256 count, uint256 positions);
    error NoPendingSweep();
    error PickOutOfRange(uint256 pick);

    constructor(IPriceOracle oracle_, uint16 ltBps_) {
        if (ltBps_ == 0 || ltBps_ > BPS) revert InvalidLiquidationThreshold();
        oracle = oracle_;
        ltBps = ltBps_;
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Positions
    // ---------------------------------------------------------------------------------------------------------------

    function openPosition(
        externalEuint64 encCollateral,
        externalEuint64 encDebt,
        bytes calldata inputProof
    ) external returns (uint256 id) {
        euint64 c = FHE.fromExternal(encCollateral, inputProof);
        euint64 d = FHE.fromExternal(encDebt, inputProof);
        FHE.allowThis(c);
        FHE.allowThis(d);
        // The owner may user-decrypt their own position.
        FHE.allow(c, msg.sender);
        FHE.allow(d, msg.sender);

        id = _positions.length;
        _positions.push(Position({collateral: c, debt: d}));
        emit PositionOpened(id, msg.sender);
    }

    function positionCount() external view returns (uint256) {
        return _positions.length;
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Sweep
    // ---------------------------------------------------------------------------------------------------------------

    /// @notice Sweeps positions 0..BATCH_SIZE-1.
    function sweep() external returns (euint8) {
        return _sweep(0, BATCH_SIZE);
    }

    /// @notice Sweeps `count` positions from `start`. Used to probe the per-transaction FHE limits.
    function sweepRange(uint256 start, uint256 count) external returns (euint8) {
        return _sweep(start, count);
    }

    /// @notice Verifies the KMS-signed cleartext of `lastPick` and records it.
    /// @param abiEncodedCleartexts ABI-encoded cleartext of `lastPick`, as returned by the relayer.
    /// @param decryptionProof KMS decryption proof, as returned by the relayer.
    function finalizeSweep(bytes calldata abiEncodedCleartexts, bytes calldata decryptionProof) external returns (uint8) {
        if (!pickPending) revert NoPendingSweep();

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(lastPick);
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);

        uint256 pick = abi.decode(abiEncodedCleartexts, (uint256));
        if (pick > NONE) revert PickOutOfRange(pick);

        pickPending = false;
        lastPickClear = uint8(pick);
        emit SweepFinalized(handles[0], uint8(pick));
        return uint8(pick);
    }

    function _sweep(uint256 start, uint256 count) internal returns (euint8 pick) {
        uint256 n = _positions.length;
        if (count == 0 || count > MAX_BATCH || start + count > n) revert BadBatch(start, count, n);

        uint256 k = _priceTimesLt();

        // Walk the batch from the end so that the lowest unhealthy index is selected last and wins.
        pick = FHE.asEuint8(NONE);
        for (uint256 j = count; j > 0; ) {
            unchecked {
                --j;
            }
            ebool unhealthy = _isUnhealthy(_positions[start + j], k);
            // j < count <= MAX_BATCH = 255, so the cast is safe and j never collides with NONE.
            pick = FHE.select(unhealthy, FHE.asEuint8(uint8(j)), pick);
        }

        FHE.allowThis(pick);
        FHE.makePubliclyDecryptable(pick);

        lastPick = pick;
        pickPending = true;
        emit SweepRequested(start, count, FHE.toBytes32(pick));
    }

    /// @dev P * LT. Must fit in 64 bits so that C (< 2^64) * k fits in 128 bits.
    function _priceTimesLt() internal view returns (uint256 k) {
        uint256 p = oracle.price();
        k = p * ltBps;
        if (k > type(uint64).max) revert PriceTooLarge(p);
    }

    /// @dev C * k < D * BPS * PRICE_SCALE, in euint128.
    ///      Bounds: C*k < 2^64 * 2^64 = 2^128; D * 1e12 < 2^64 * 2^40 = 2^104. Neither side can wrap.
    function _isUnhealthy(Position storage pos, uint256 k) internal virtual returns (ebool) {
        euint128 lhs = FHE.mul(FHE.asEuint128(pos.collateral), uint128(k));
        euint128 rhs = FHE.mul(FHE.asEuint128(pos.debt), uint128(BPS * PRICE_SCALE));
        return FHE.lt(lhs, rhs);
    }
}
