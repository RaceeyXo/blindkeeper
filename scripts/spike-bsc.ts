/**
 * Phase 1 spike on BSC testnet (chain 97).
 *
 *   npm run compile && npm run spike:bsc
 *
 * 1. Reads the live per-transaction HCU caps from the FHEVM host contracts and predicts the largest sweep batch.
 * 2. Deploys MockOracle ($600) and HealthSpike (LT 80%), or reuses SPIKE_ADDRESS.
 * 3. Opens 4 encrypted positions (healthy, unhealthy, healthy, unhealthy), so the expected pick is 1.
 * 4. Runs one sweep, then publicly decrypts `pick` through the Zama relayer and times it.
 * 5. Submits the cleartext + KMS proof to finalizeSweep (FHE.checkSignatures on chain).
 * 6. Optionally (SPIKE_PROBE_UP_TO=n) opens n positions and finds the largest batch with eth_estimateGas.
 *
 * Env (.env): PRIVATE_KEY, BSC_TESTNET_RPC_URL, SEPOLIA_RPC_URL; optional ZAMA_RELAYER_URL, ZAMA_RELAYER_API_KEY,
 * SPIKE_ADDRESS, SPIKE_PROBE_UP_TO.
 *
 * Decryption rule: the only value this script decrypts is `pick`.
 */
import 'dotenv/config';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bscTestnet as fhevmBscTestnet, sepolia as fhevmSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import {
  type Abi,
  type Address,
  type Hex,
  createPublicClient,
  createWalletClient,
  defineChain,
  formatEther,
  getAddress,
  getContract,
  http,
  parseAbi,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet, sepolia } from 'viem/chains';

// ---------------------------------------------------------------------------------------------------------------
// Constants measured in mock mode (test/HealthSpike.limits.ts). The mock runs the same HCULimit contract and costs.
// ---------------------------------------------------------------------------------------------------------------
const HCU_PER_POSITION = 1_662_096; // 2x mul(euint128, scalar) + lt(euint128) + select(euint8)
const HCU_BASE = 32; // asEuint8(NONE)
const DEPTH_FIRST_POSITION = 966_032; // depth of a 1-position sweep
const DEPTH_PER_EXTRA_POSITION = 55_000; // one more select in the chain

const UNIT = 10n ** 6n;
const USD = 10n ** 8n;
const LT_BPS = 8000;
const HEALTHY = [10n * UNIT, 1_000n * UNIT] as const; // 10 BNB / $1,000 at $600
const UNHEALTHY = [10n * UNIT, 5_000n * UNIT] as const; // 10 BNB / $5,000 at $600
const EXPECTED_PICK = 1;

const DECRYPT_TIMEOUT_MS = 10 * 60_000;
const DECRYPT_RETRY_MS = 5_000;

// Coprocessor (FHEVMExecutor) on BSC testnet, from ZamaConfig._getBscTestnetConfig().
const BSC_TESTNET_EXECUTOR: Address = '0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08';

// ---------------------------------------------------------------------------------------------------------------

function env(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') throw new Error(`Missing ${name} in .env (see .env.example)`);
  return v;
}

function artifact(path: string, name: string): { abi: Abi; bytecode: Hex } {
  const file = join(import.meta.dirname, '..', 'artifacts', 'contracts', path, `${name}.json`);
  const json = JSON.parse(readFileSync(file, 'utf8')) as { abi: Abi; bytecode: Hex };
  return { abi: json.abi, bytecode: json.bytecode };
}

function ms(n: number): string {
  return `${(n / 1000).toFixed(1)}s`;
}

async function main(): Promise<void> {
  const account = privateKeyToAccount(env('PRIVATE_KEY') as Hex);
  const chain = defineChain({ ...bscTestnet, rpcUrls: { default: { http: [env('BSC_TESTNET_RPC_URL')] } } });
  const publicClient = createPublicClient({ chain, transport: http() });
  const wallet = createWalletClient({ account, chain, transport: http() });
  const sepoliaClient = createPublicClient({ chain: sepolia, transport: http(env('SEPOLIA_RPC_URL')) });

  const chainId = await publicClient.getChainId();
  if (chainId !== 97) throw new Error(`Expected BSC testnet (97), got chain ${String(chainId)}`);
  const balance = await publicClient.getBalance({ address: account.address });
  console.log(`Deployer ${account.address}  balance ${formatEther(balance)} tBNB`);

  const results: Record<string, unknown> = { network: 'bscTestnet', chainId, deployer: account.address };

  // ---- 1. Live HCU caps ------------------------------------------------------------------------------------------
  const executor = getContract({
    address: BSC_TESTNET_EXECUTOR,
    abi: parseAbi([
      'function getHCULimitAddress() view returns (address)',
      'function getVersion() view returns (string)',
    ]),
    client: publicClient,
  });
  const hcuLimitAddress = await executor.read.getHCULimitAddress();
  const hcuLimit = getContract({
    address: hcuLimitAddress,
    abi: parseAbi([
      'function getMaxHCUPerTx() view returns (uint48)',
      'function getMaxHCUDepthPerTx() view returns (uint48)',
      'function getGlobalHCUCapPerBlock() view returns (uint48)',
      'function getVersion() view returns (string)',
    ]),
    client: publicClient,
  });
  const [maxPerTx, maxDepth, perBlock, hcuVersion, execVersion] = await Promise.all([
    hcuLimit.read.getMaxHCUPerTx(),
    hcuLimit.read.getMaxHCUDepthPerTx(),
    hcuLimit.read.getGlobalHCUCapPerBlock(),
    hcuLimit.read.getVersion(),
    executor.read.getVersion(),
  ]);
  const byTotal = Math.floor((maxPerTx - HCU_BASE) / HCU_PER_POSITION);
  const byDepth = Math.floor((maxDepth - DEPTH_FIRST_POSITION) / DEPTH_PER_EXTRA_POSITION) + 1;
  const predictedMaxBatch = Math.min(byTotal, byDepth, 255);
  results.hcu = { hcuLimitAddress, hcuVersion, execVersion, maxPerTx, maxDepth, perBlock, predictedMaxBatch };
  console.log(`HCULimit ${hcuLimitAddress} (${hcuVersion}); executor ${execVersion}`);
  console.log(`  maxHCUPerTx=${String(maxPerTx)} maxHCUDepthPerTx=${String(maxDepth)} perBlock=${String(perBlock)}`);
  console.log(
    `  predicted max batch: ${String(predictedMaxBatch)} (total cap -> ${String(byTotal)}, depth cap -> ${String(byDepth)})`,
  );

  // ---- 2. Deploy or reuse ----------------------------------------------------------------------------------------
  const spikeArtifact = artifact('spikes/HealthSpike.sol', 'HealthSpike');
  const reuse = process.env.SPIKE_ADDRESS ?? '';
  let spikeAddress: Address;
  if (reuse === '') {
    const oracleArtifact = artifact('MockOracle.sol', 'MockOracle');
    const oracleHash = await wallet.deployContract({ ...oracleArtifact, args: [account.address, 600n * USD] });
    const oracleRcpt = await publicClient.waitForTransactionReceipt({ hash: oracleHash });
    const spikeHash = await wallet.deployContract({ ...spikeArtifact, args: [oracleRcpt.contractAddress, LT_BPS] });
    const spikeRcpt = await publicClient.waitForTransactionReceipt({ hash: spikeHash });
    if (spikeRcpt.contractAddress == null) throw new Error('HealthSpike deployment failed');
    spikeAddress = spikeRcpt.contractAddress;
    results.deploy = {
      oracle: oracleRcpt.contractAddress,
      spike: spikeAddress,
      gasOracle: oracleRcpt.gasUsed,
      gasSpike: spikeRcpt.gasUsed,
    };
    console.log(`MockOracle ${String(oracleRcpt.contractAddress)}  HealthSpike ${spikeAddress}`);
  } else {
    spikeAddress = getAddress(reuse);
    console.log(`Reusing HealthSpike ${spikeAddress}`);
  }
  const spike = getContract({
    address: spikeAddress,
    abi: spikeArtifact.abi,
    client: { public: publicClient, wallet },
  });

  // ---- 3. FHEVM client and encrypted positions ------------------------------------------------------------------
  setFhevmRuntimeConfig({});
  const relayerUrl = process.env.ZAMA_RELAYER_URL;
  const fhevmChain =
    relayerUrl === undefined || relayerUrl === ''
      ? fhevmBscTestnet
      : { ...fhevmBscTestnet, fhevm: { ...fhevmBscTestnet.fhevm, relayerUrl } };
  const fhevm = createFhevmClient({
    publicClient,
    chain: fhevmChain,
    // BSC is not an Ethereum host chain: the FHE key is checked against KMSGeneration on Sepolia.
    options: { keyVerification: { chain: fhevmSepolia, client: sepoliaClient } },
  });
  await fhevm.ready;
  const apiKey = process.env.ZAMA_RELAYER_API_KEY;
  const relayerOptions =
    apiKey === undefined || apiKey === '' ? undefined : { auth: { type: 'ApiKeyHeader' as const, value: apiKey } };

  const probeUpTo = Number(process.env.SPIKE_PROBE_UP_TO ?? '0');
  const wanted = Math.max(4, probeUpTo);
  const existing = Number(await spike.read.positionCount());
  const openGas: bigint[] = [];
  for (let i = existing; i < wanted; i++) {
    const [c, d] = i % 2 === 0 ? HEALTHY : UNHEALTHY;
    const t0 = Date.now();
    const input = await fhevm.encryptValues({
      values: [
        { type: 'uint64', value: c },
        { type: 'uint64', value: d },
      ],
      contractAddress: spikeAddress,
      userAddress: account.address,
      options: relayerOptions,
    });
    const hash = await spike.write.openPosition([input.encryptedValues[0], input.encryptedValues[1], input.inputProof]);
    const rcpt = await publicClient.waitForTransactionReceipt({ hash });
    openGas.push(rcpt.gasUsed);
    console.log(
      `openPosition #${String(i)}: gas ${String(rcpt.gasUsed)}  (encrypt + proof + tx ${ms(Date.now() - t0)})`,
    );
  }
  results.openPositionGas = openGas;

  // ---- 4. Sweep and public decryption ----------------------------------------------------------------------------
  const sweepHash = await spike.write.sweep();
  const sweepRcpt = await publicClient.waitForTransactionReceipt({ hash: sweepHash });
  const sweepMinedAt = Date.now();
  const pickHandle = (await spike.read.lastPick()) as Hex;
  console.log(`sweep(): gas ${String(sweepRcpt.gasUsed)}  tx ${sweepHash}  pick handle ${pickHandle}`);

  let decrypted: Awaited<ReturnType<typeof fhevm.decryptPublicValuesWithSignatures>> | undefined;
  let attempts = 0;
  let lastError: unknown;
  while (Date.now() - sweepMinedAt < DECRYPT_TIMEOUT_MS) {
    attempts++;
    try {
      decrypted = await fhevm.decryptPublicValuesWithSignatures({
        encryptedValues: [pickHandle],
        options: relayerOptions,
      });
      break;
    } catch (e) {
      // Usually: the coprocessor has not computed the handle yet, or the ACL change has not reached the gateway.
      lastError = e;
      await new Promise((r) => setTimeout(r, DECRYPT_RETRY_MS));
    }
  }
  if (decrypted === undefined) throw new Error(`Public decryption timed out: ${String(lastError)}`);
  const decryptLatency = Date.now() - sweepMinedAt;
  const pick = Number(decrypted.clearValues[0].value);
  console.log(
    `pick = ${String(pick)} (expected ${String(EXPECTED_PICK)})  decryption latency ${ms(decryptLatency)} after sweep mined, ${String(attempts)} attempt(s)`,
  );

  // ---- 5. On-chain verification ----------------------------------------------------------------------------------
  const { abiEncodedCleartexts, decryptionProof } = decrypted.checkSignaturesArgs;
  const finHash = await spike.write.finalizeSweep([abiEncodedCleartexts, decryptionProof]);
  const finRcpt = await publicClient.waitForTransactionReceipt({ hash: finHash });
  const onChainPick = Number(await spike.read.lastPickClear());
  console.log(`finalizeSweep(): gas ${String(finRcpt.gasUsed)}  on-chain pick ${String(onChainPick)}`);

  results.sweep = {
    tx: sweepHash,
    gas: sweepRcpt.gasUsed,
    pick,
    expectedPick: EXPECTED_PICK,
    decryptLatencyMs: decryptLatency,
    decryptAttempts: attempts,
    finalizeGas: finRcpt.gasUsed,
    onChainPick,
  };

  // ---- 6. Optional batch-size probe (no FHE work is executed: estimateGas only) --------------------------------
  if (probeUpTo > 0) {
    let maxOk = 0;
    for (let n = 1; n <= probeUpTo; n++) {
      try {
        const gas = await publicClient.estimateContractGas({
          address: spikeAddress,
          abi: spikeArtifact.abi,
          functionName: 'sweepRange',
          args: [0n, BigInt(n)],
          account,
        });
        maxOk = n;
        console.log(`  sweepRange(0, ${String(n)}): estimateGas ${String(gas)}`);
      } catch (e) {
        const msg = String(e);
        const reason = msg.includes('0x77e3c293')
          ? 'HCUTransactionLimitExceeded'
          : msg.includes('0xfc344870')
            ? 'HCUTransactionDepthLimitExceeded'
            : msg.slice(0, 120);
        console.log(`  sweepRange(0, ${String(n)}): reverts (${reason})`);
        break;
      }
    }
    results.probedMaxBatch = maxOk;
  }

  const ok = pick === EXPECTED_PICK && onChainPick === EXPECTED_PICK;
  console.log(`\n${ok ? 'PASS' : 'FAIL'}: end-to-end sweep on BSC testnet`);
  console.log(JSON.stringify(results, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2));
  if (!ok) process.exitCode = 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
