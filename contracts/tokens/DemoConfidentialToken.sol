// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, externalEuint64, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";

/// @title DemoConfidentialToken
/// @notice ERC-7984 confidential token with an open demo faucet. Testnet and demo use only.
/// @dev Balances are `euint64` with 6 decimals (ERC7984 default). Transfers never revert on insufficient balance: they
///      move zero. Callers that release value must gate it on the returned `transferred` handle.
abstract contract DemoConfidentialToken is ZamaBscConfig, ERC7984 {
    /// @notice Largest amount one demo mint may create (1,000,000 whole tokens).
    uint64 public constant MAX_DEMO_MINT = 1_000_000 * 10 ** 6;

    error DemoMintTooLarge(uint64 amount);

    constructor(string memory name_, string memory symbol_) ERC7984(name_, symbol_, "") {}

    /// @notice Demo faucet with a plaintext amount. The amount is public in calldata, which is fine for a faucet.
    function mint(address to, uint64 amount) external returns (euint64 minted) {
        if (amount > MAX_DEMO_MINT) revert DemoMintTooLarge(amount);
        minted = _mint(to, FHE.asEuint64(amount));
    }

    /// @notice Demo faucet with an encrypted amount, so the minted amount stays private.
    /// @dev No cap check: the amount is encrypted. Demo only.
    function mintEncrypted(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 minted) {
        minted = _mint(to, FHE.fromExternal(encryptedAmount, inputProof));
    }
}
