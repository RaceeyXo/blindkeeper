/**
 * Shared BSC testnet setup for the bots: viem clients from .env, an @fhevm/sdk client, and public decryption with
 * retries. Env: PRIVATE_KEY, BSC_TESTNET_RPC_URL, SEPOLIA_RPC_URL; optional ZAMA_RELAYER_URL, ZAMA_RELAYER_API_KEY.
 */
import 'dotenv/config';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bscTestnet as fhevmBscTestnet, sepolia as fhevmSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, hasFhevmRuntimeConfig, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { type Abi, type Hex, createPublicClient, createWalletClient, defineChain, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet, sepolia } from 'viem/chains';

import type { PickDecryption } from '../keeper/core.ts';

export function env(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') throw new Error(`Missing ${name} in .env (see .env.example)`);
  return v;
}

/** Reads deployments/bsc-testnet.json written by `npm run deploy:bsc`. */
export function deployment(): Record<string, Hex> {
  const file = join(import.meta.dirname, '..', '..', 'deployments', 'bsc-testnet.json');
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, Hex>;
}

/** Reads a compiled artifact (run `npm run compile` first). */
export function artifact(sourcePath: string, name: string): { abi: Abi; bytecode: Hex } {
  const file = join(import.meta.dirname, '..', '..', 'artifacts', 'contracts', sourcePath, `${name}.json`);
  return JSON.parse(readFileSync(file, 'utf8')) as { abi: Abi; bytecode: Hex };
}

/** @param privateKeyVar env var holding the key (default PRIVATE_KEY; bots can use their own). */
export async function connectBscTestnet(privateKeyVar = 'PRIVATE_KEY') {
  const account = privateKeyToAccount(env(privateKeyVar) as Hex);
  const chain = defineChain({ ...bscTestnet, rpcUrls: { default: { http: [env('BSC_TESTNET_RPC_URL')] } } });
  const publicClient = createPublicClient({ chain, transport: http() });
  const walletClient = createWalletClient({ account, chain, transport: http() });
  const sepoliaClient = createPublicClient({ chain: sepolia, transport: http(env('SEPOLIA_RPC_URL')) });

  const chainId = await publicClient.getChainId();
  if (chainId !== 97) throw new Error(`Expected BSC testnet (97), got chain ${String(chainId)}`);

  if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({});
  const relayerUrl = process.env.ZAMA_RELAYER_URL ?? '';
  const fhevmChain =
    relayerUrl === '' ? fhevmBscTestnet : { ...fhevmBscTestnet, fhevm: { ...fhevmBscTestnet.fhevm, relayerUrl } };
  const fhevm = createFhevmClient({
    publicClient,
    chain: fhevmChain,
    // BSC is not an Ethereum host chain: the SDK checks the FHE key against KMSGeneration on Sepolia.
    options: { keyVerification: { chain: fhevmSepolia, client: sepoliaClient } },
  });
  await fhevm.ready;

  const apiKey = process.env.ZAMA_RELAYER_API_KEY ?? '';
  const relayerOptions = apiKey === '' ? undefined : { auth: { type: 'ApiKeyHeader' as const, value: apiKey } };

  /** Public decryption of a euint8 with the KMS proof, retrying until the coprocessor and gateway catch up. */
  async function decryptPick(handle: Hex, timeoutMs = 10 * 60_000, retryMs = 5_000): Promise<PickDecryption> {
    const t0 = Date.now();
    let lastError: unknown;
    while (Date.now() - t0 < timeoutMs) {
      try {
        const r = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [handle], options: relayerOptions });
        return {
          pick: Number(r.clearValues[0].value),
          abiEncodedCleartexts: r.checkSignaturesArgs.abiEncodedCleartexts,
          decryptionProof: r.checkSignaturesArgs.decryptionProof,
        };
      } catch (e) {
        lastError = e;
        await new Promise((r) => setTimeout(r, retryMs));
      }
    }
    throw new Error(`Public decryption timed out: ${String(lastError)}`);
  }

  /** Public decryption of several handles with the KMS proof, retrying like decryptPick. */
  async function decryptPublicWithProof(handles: Hex[], timeoutMs = 10 * 60_000, retryMs = 5_000) {
    const t0 = Date.now();
    let lastError: unknown;
    while (Date.now() - t0 < timeoutMs) {
      try {
        const r = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: handles, options: relayerOptions });
        return {
          abiEncodedCleartexts: r.checkSignaturesArgs.abiEncodedCleartexts,
          decryptionProof: r.checkSignaturesArgs.decryptionProof,
        };
      } catch (e) {
        lastError = e;
        await new Promise((r) => setTimeout(r, retryMs));
      }
    }
    throw new Error(`Public decryption timed out: ${String(lastError)}`);
  }

  /** Encrypts one value for `contractAddress`, as this account (or as `userAddress`, the account that will send it). */
  async function encryptOne(
    type: 'uint16' | 'uint64',
    value: number | bigint,
    contractAddress: Hex,
    userAddress: Hex = account.address,
  ) {
    const r = await fhevm.encryptValues({
      values: [{ type, value }],
      contractAddress,
      userAddress,
      options: relayerOptions,
    });
    return { handle: r.encryptedValues[0] as Hex, inputProof: r.inputProof };
  }

  return {
    account,
    publicClient,
    walletClient,
    fhevm,
    relayerOptions,
    decryptPick,
    decryptPublicWithProof,
    encryptOne,
  };
}
