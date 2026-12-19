// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {DemoConfidentialToken} from "./DemoConfidentialToken.sol";

/// @title cBNB: confidential demo BNB (collateral asset)
contract ConfidentialBNB is DemoConfidentialToken {
    constructor() DemoConfidentialToken("Confidential BNB", "cBNB") {}
}
