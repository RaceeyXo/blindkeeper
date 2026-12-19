// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {DemoConfidentialToken} from "./DemoConfidentialToken.sol";

/// @title cUSD: confidential demo dollar (debt asset)
contract ConfidentialUSD is DemoConfidentialToken {
    constructor() DemoConfidentialToken("Confidential USD", "cUSD") {}
}
