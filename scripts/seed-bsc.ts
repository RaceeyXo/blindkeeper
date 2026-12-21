/**
 * Opens the demo book on a BSC testnet deployment: the same six borrowers in both markets (10 BNB each, debts
 * $2,000 to $4,700 at $600), as in the recorded replay.
 *
 *   npm run deploy:bsc && npm run seed:bsc
 *
 * Borrower keys are derived from PRIVATE_KEY, so re-running finds the same accounts and skips positions that exist.
 * The deployer funds each borrower with SEED_GAS_WEI (default 0.01 tBNB) for gas when it has less than half that.
 */
import { type Abi, type Hex, concat, createWalletClient, http, keccak256, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { artifact, connectBscTestnet, deployment, env } from '../bots/lib/bsc.ts';

const UNIT = 10n ** 6n;
const COLLATERAL = 10n;
const BORROWERS = [
  { name: 'Ada', debt: 2_000n },
  { name: 'Ben', debt: 3_200n },
  { name: 'Chioma', debt: 3_800n },
  { name: 'Dayo', debt: 4_100n },
  { name: 'Emeka', debt: 4_500n },
  { name: 'Funmi', debt: 4_700n },
];

async function main(): Promise<void> {
  const d = deployment();
  const { publicClient, walletClient, encryptOne } = await connectBscTestnet();
  const gas = BigInt(process.env.SEED_GAS_WEI ?? String(10n ** 16n));
  const abi = {
    erc20: artifact('public/DemoERC20.sol', 'DemoERC20').abi,
    lend: artifact('public/PublicLend.sol', 'PublicLend').abi,
    cBNB: artifact('tokens/ConfidentialBNB.sol', 'ConfidentialBNB').abi,
    market: artifact('LendingMarket.sol', 'LendingMarket').abi,
  };

  for (const [i, b] of BORROWERS.entries()) {
    const key = keccak256(concat([env('PRIVATE_KEY') as Hex, toHex(`blindkeeper-borrower-${String(i)}`)]));
    const account = privateKeyToAccount(key);
    const wallet = createWalletClient({
      account,
      chain: walletClient.chain,
      transport: http(env('BSC_TESTNET_RPC_URL')),
    });
    console.log(`${b.name.padEnd(7)} ${account.address}`);

    if ((await publicClient.getBalance({ address: account.address })) < gas / 2n) {
      const hash = await walletClient.sendTransaction({ to: account.address, value: gas });
      await publicClient.waitForTransactionReceipt({ hash });
    }

    const send = async (address: Hex, contractAbi: Abi, functionName: string, args: readonly unknown[]) => {
      const hash = await wallet.writeContract({ address, abi: contractAbi, functionName, args });
      const r = await publicClient.waitForTransactionReceipt({ hash });
      if (r.status !== 'success') throw new Error(`${b.name}: ${functionName} reverted (${hash})`);
    };

    // PublicLend
    const [collateral] = (await publicClient.readContract({
      address: d.publicLend,
      abi: abi.lend,
      functionName: 'positions',
      args: [account.address],
    })) as readonly [bigint, bigint];
    if (collateral === 0n) {
      await send(d.publicBNB, abi.erc20, 'mint', [account.address, COLLATERAL * UNIT]);
      await send(d.publicBNB, abi.erc20, 'approve', [d.publicLend, 2n ** 255n]);
      await send(d.publicLend, abi.lend, 'deposit', [COLLATERAL * UNIT]);
      await send(d.publicLend, abi.lend, 'borrow', [b.debt * UNIT]);
      console.log('        PublicLend position opened');
    }

    // BlindKeeper
    const hasPosition = await publicClient
      .readContract({ address: d.market, abi: abi.market, functionName: 'positionIdOf', args: [account.address] })
      .then(() => true)
      .catch(() => false);
    if (!hasPosition) {
      await send(d.cBNB, abi.cBNB, 'mint', [account.address, COLLATERAL * UNIT]);
      await send(d.cBNB, abi.cBNB, 'setOperator', [d.market, 2 ** 47]);
      const dep = await encryptOne('uint64', COLLATERAL * UNIT, d.market, account.address);
      await send(d.market, abi.market, 'deposit', [dep.handle, dep.inputProof]);
      const bor = await encryptOne('uint64', b.debt * UNIT, d.market, account.address);
      await send(d.market, abi.market, 'borrow', [bor.handle, bor.inputProof]);
      console.log('        BlindKeeper position opened');
    }
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
