// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {HealthSpike, IPriceOracle} from "./HealthSpike.sol";

/// @title HealthSpikeOverflowProbe
/// @notice TEST ONLY. Same sweep as HealthSpike, but the health products are computed in euint64. Exists to show that
///         euint64 wraps at realistic position sizes (docs/DECISIONS.md, D-002). Never deploy outside tests.
contract HealthSpikeOverflowProbe is HealthSpike {
    constructor(IPriceOracle oracle_, uint16 ltBps_) HealthSpike(oracle_, ltBps_) {}

    function _isUnhealthy(Position storage pos, uint256 k) internal override returns (ebool) {
        // Both products silently wrap modulo 2^64.
        euint64 lhs = FHE.mul(pos.collateral, uint64(k));
        euint64 rhs = FHE.mul(pos.debt, uint64(BPS * PRICE_SCALE));
        return FHE.lt(lhs, rhs);
    }
}
