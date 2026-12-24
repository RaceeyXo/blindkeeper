/**
 * Zama's official test tokens on BSC testnet (chain 97), used as BlindKeeper's debt token there (D-024).
 *
 * - cUSDCMock: ERC-7984 confidential wrapper (OpenZeppelin ERC7984ERC20Wrapper behind an upgradeable proxy owned by
 *   Zama's testnet DAO). Listed in github.com/zama-ai/protocol-registry, testnet.md (BNB_CONFIDENTIAL_USDC_MOCK).
 * - USDCMock: its plain ERC-20 underlying, 6 decimals, open `mint(to, amount)` capped at 1,000,000 USDC per call.
 *   Listed in Zama's BNB Chain launch post; checked on chain as `cUSDCMock.underlying()`.
 *
 * There is no faucet for the confidential token itself: mint USDCMock, approve the wrapper, then `wrap(to, amount)`.
 */
import { type Address, type PublicClient, type WalletClient, parseAbi } from 'viem';

export const ZAMA_CUSDC_MOCK: Address = '0xbD875FBC6048461f703691793049Da082CeF9e78';
export const ZAMA_USDC_MOCK: Address = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC';

/** USDCMock's per-call mint cap (1,000,000 USDC, 6 decimals). */
export const USDC_MOCK_MAX_MINT = 1_000_000n * 10n ** 6n;

export const wrapperAbi = parseAbi([
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function underlying() view returns (address)',
  'function rate() view returns (uint256)',
  'function paused() view returns (bool)',
  'function wrap(address to, uint256 amount) returns (bytes32)',
  'function setOperator(address operator, uint48 until)',
]);

export const usdcMockAbi = parseAbi([
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

export interface DebtTokenInfo {
  debtToken: Address;
  debtUnderlying: Address;
  symbol: string;
  decimals: number;
}

/**
 * Checks that a wrapper is usable as BlindKeeper's debt token: 6 decimals on both sides (the market's UNIT), a 1:1
 * rate, the expected underlying, and not paused. Throws on any mismatch, before anything is deployed or sent.
 */
export async function checkDebtToken(
  publicClient: PublicClient,
  wrapper: Address = ZAMA_CUSDC_MOCK,
  expectedUnderlying: Address = ZAMA_USDC_MOCK,
): Promise<DebtTokenInfo> {
  const w = { address: wrapper, abi: wrapperAbi } as const;
  const [decimals, symbol, underlying, rate, paused] = await Promise.all([
    publicClient.readContract({ ...w, functionName: 'decimals' }),
    publicClient.readContract({ ...w, functionName: 'symbol' }),
    publicClient.readContract({ ...w, functionName: 'underlying' }),
    publicClient.readContract({ ...w, functionName: 'rate' }),
    publicClient.readContract({ ...w, functionName: 'paused' }),
  ]);
  const underlyingDecimals = await publicClient.readContract({
    address: underlying,
    abi: usdcMockAbi,
    functionName: 'decimals',
  });

  const problems: string[] = [];
  if (underlying.toLowerCase() !== expectedUnderlying.toLowerCase())
    problems.push(`underlying is ${underlying}, expected ${expectedUnderlying}`);
  if (decimals !== 6) problems.push(`wrapper has ${String(decimals)} decimals, expected 6`);
  if (underlyingDecimals !== 6) problems.push(`underlying has ${String(underlyingDecimals)} decimals, expected 6`);
  if (rate !== 1n) problems.push(`wrap rate is ${String(rate)}, expected 1`);
  if (paused) problems.push('wrapper is paused (set DEBT_TOKEN=demo to use BlindKeeper’s own token)');
  if (problems.length > 0) throw new Error(`Debt token ${wrapper} is not usable: ${problems.join('; ')}`);

  return { debtToken: wrapper, debtUnderlying: underlying, symbol, decimals };
}

/**
 * Mints `amount` USDCMock to the sender (in calls of at most 1,000,000), approves the wrapper and wraps it to `to`.
 * The wrapped amount is public in calldata, like any wrap.
 */
export async function mintAndWrap(
  publicClient: PublicClient,
  walletClient: WalletClient,
  to: Address,
  amount: bigint,
  wrapper: Address = ZAMA_CUSDC_MOCK,
  underlying: Address = ZAMA_USDC_MOCK,
): Promise<`0x${string}`[]> {
  const account = walletClient.account;
  if (account === undefined) throw new Error('walletClient has no account');
  const hashes: `0x${string}`[] = [];
  const chain = walletClient.chain;
  const wait = async (hash: `0x${string}`, what: string) => {
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`${what} reverted: ${hash}`);
    hashes.push(hash);
  };

  for (let left = amount; left > 0n;) {
    const chunk = left < USDC_MOCK_MAX_MINT ? left : USDC_MOCK_MAX_MINT;
    const args = [account.address, chunk] as const;
    await wait(
      await walletClient.writeContract({
        address: underlying,
        abi: usdcMockAbi,
        functionName: 'mint',
        args,
        account,
        chain,
      }),
      'mint',
    );
    left -= chunk;
  }
  await wait(
    await walletClient.writeContract({
      address: underlying,
      abi: usdcMockAbi,
      functionName: 'approve',
      args: [wrapper, amount],
      account,
      chain,
    }),
    'approve',
  );
  await wait(
    await walletClient.writeContract({
      address: wrapper,
      abi: wrapperAbi,
      functionName: 'wrap',
      args: [to, amount],
      account,
      chain,
    }),
    'wrap',
  );
  return hashes;
}
