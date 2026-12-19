import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

void describe('cUSD / cBNB demo tokens', async function () {
  const { fhevm, viem } = await network.create();
  const [alice, bob] = await viem.getWalletClients();

  type BalanceReader = {
    address: `0x${string}`;
    read: { confidentialBalanceOf: (args: [`0x${string}`]) => Promise<`0x${string}`> };
  };

  // Only a user's own balances are ever decrypted (user decryption).
  async function balanceOf(token: BalanceReader, user: typeof alice) {
    return fhevm.helpers.decryptUint64({
      euint64: await token.read.confidentialBalanceOf([user.account.address]),
      contractAddress: token.address,
      userAddress: user.account.address,
    });
  }

  for (const [name, symbol] of [
    ['ConfidentialUSD', 'cUSD'],
    ['ConfidentialBNB', 'cBNB'],
  ] as const) {
    void describe(symbol, function () {
      void it('has the right metadata and 6 decimals', async function () {
        const token = await viem.deployContract(name);

        assert.equal(await token.read.symbol(), symbol);
        assert.equal(await token.read.decimals(), 6);
      });

      void it('mints a plaintext demo amount', async function () {
        const token = await viem.deployContract(name);

        await token.write.mint([alice.account.address, 1_000_000n]);

        assert.equal(await balanceOf(token, alice), 1_000_000n);
      });

      void it('mints an encrypted demo amount', async function () {
        const token = await viem.deployContract(name);
        const enc = await fhevm.helpers.encryptUint64({
          value: 42_000_000n,
          contractAddress: token.address,
          userAddress: alice.account.address,
        });

        await token.write.mintEncrypted([alice.account.address, enc.externalEuint64, enc.inputProof]);

        assert.equal(await balanceOf(token, alice), 42_000_000n);
      });

      void it('caps the plaintext demo mint', async function () {
        const token = await viem.deployContract(name);
        const tooMuch = (await token.read.MAX_DEMO_MINT()) + 1n;

        await viem.assertions.revertWithCustomError(
          token.write.mint([alice.account.address, tooMuch]),
          token,
          'DemoMintTooLarge',
        );
      });

      void it('moves zero instead of reverting when the balance is too low', async function () {
        const token = await viem.deployContract(name);
        await token.write.mint([alice.account.address, 5_000_000n]);
        const enc = await fhevm.helpers.encryptUint64({
          value: 9_000_000n,
          contractAddress: token.address,
          userAddress: alice.account.address,
        });

        // Does not revert.
        await token.write.confidentialTransfer([bob.account.address, enc.externalEuint64, enc.inputProof]);

        assert.equal(await balanceOf(token, alice), 5_000_000n);
        assert.equal(await balanceOf(token, bob), 0n);
      });
    });
  }
});
