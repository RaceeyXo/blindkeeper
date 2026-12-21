/**
 * Live mode: reads a BSC testnet deployment (public/deployment.json, written by `npm run deploy:bsc`) straight from
 * the chain and turns it into the same Frame the replay uses. Reads public state and logs only; decrypts nothing.
 */
import { type Address, createPublicClient, http, parseAbi, parseAbiItem } from 'viem';
import { bscTestnet } from 'viem/chains';

import { bucketize } from '../../bots/hunter/heatmap';
import type { DemoEvent, Frame } from './scenario';

export interface Deployment {
  chainId: number;
  fromBlock: string;
  oracle: Address;
  market: Address;
  blindSweep: Address;
  auction: Address;
  publicLend: Address;
}

export const DEFAULT_RPC = 'https://bsc-testnet-rpc.publicnode.com';
const USD = 10n ** 8n;
/** Most public RPCs cap eth_getLogs ranges; stay under that. */
const LOG_WINDOW = 45_000n;

const oracleAbi = parseAbi(['function price() view returns (uint256)']);
const lendAbi = parseAbi([
  'function ownerCount() view returns (uint256)',
  'function owners(uint256) view returns (address)',
  'function positions(address) view returns (uint256 collateral, uint256 debt)',
  'function liquidationPrice(address) view returns (uint256)',
]);
const marketAbi = parseAbi([
  'function positionCount() view returns (uint256)',
  'function positionInfo(uint256) view returns (address owner, bytes32 collateral, bytes32 debt, uint64 lastUpdateBlock, bool flagged)',
]);

const ev = {
  liquidated: parseAbiItem(
    'event Liquidated(address indexed owner, address indexed liquidator, uint256 debtRepaid, uint256 collateralSeized)',
  ),
  positionLiquidated: parseAbiItem(
    'event PositionLiquidated(uint256 indexed id, address indexed liquidator, uint16 discountBps)',
  ),
  sweepFinalized: parseAbiItem(
    'event SweepFinalized(uint256 indexed requestId, uint8 pick, uint256 positionId, bool flagged)',
  ),
  opened: parseAbiItem(
    'event AuctionOpened(uint256 indexed auctionId, uint256 indexed positionId, uint64 biddingEndsAt)',
  ),
  bid: parseAbiItem('event BidPlaced(uint256 indexed auctionId, address indexed bidder)'),
  won: parseAbiItem(
    'event AuctionWon(uint256 indexed auctionId, address indexed winner, uint16 discountBps, uint64 settleBy)',
  ),
  settled: parseAbiItem(
    'event AuctionSettled(uint256 indexed auctionId, address indexed liquidator, uint16 discountBps, bool fallbackPath)',
  ),
};

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const money = (v: bigint, d: number) =>
  `$${(Number(v) / 10 ** d).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

export interface LiveTotals {
  publicLiquidatedDebt: bigint;
  blindDiscounts: number[];
}

export async function readLive(
  dep: Deployment,
  rpc: string,
): Promise<{ frame: Frame; totals: LiveTotals; block: bigint }> {
  const client = createPublicClient({ chain: bscTestnet, transport: http(rpc) });
  const block = await client.getBlockNumber();
  const deployed = BigInt(dep.fromBlock);
  const fromBlock = block - deployed > LOG_WINDOW ? block - LOG_WINDOW : deployed;
  const logs = <T extends (typeof ev)[keyof typeof ev]>(address: Address, event: T) =>
    client.getLogs({ address, event, fromBlock, toBlock: block });

  const price = await client.readContract({ address: dep.oracle, abi: oracleAbi, functionName: 'price' });

  // PublicLend: everything.
  const n = await client.readContract({ address: dep.publicLend, abi: lendAbi, functionName: 'ownerCount' });
  const pubLiq = await logs(dep.publicLend, ev.liquidated);
  const pubLiqBy = new Map(pubLiq.map((l) => [l.args.owner!.toLowerCase(), short(l.args.liquidator!)]));
  const publicPositions = [];
  for (let i = 0n; i < n; i++) {
    const owner = await client.readContract({
      address: dep.publicLend,
      abi: lendAbi,
      functionName: 'owners',
      args: [i],
    });
    const [collateral, debt] = await client.readContract({
      address: dep.publicLend,
      abi: lendAbi,
      functionName: 'positions',
      args: [owner],
    });
    const liquidationPrice = await client.readContract({
      address: dep.publicLend,
      abi: lendAbi,
      functionName: 'liquidationPrice',
      args: [owner],
    });
    publicPositions.push({ owner, collateral, debt, liquidationPrice });
  }
  const map = bucketize(publicPositions, price, 20n * USD, 12);

  // BlindKeeper: owners, handles, flags.
  const m = await client.readContract({ address: dep.market, abi: marketAbi, functionName: 'positionCount' });
  const blindLiq = await logs(dep.market, ev.positionLiquidated);
  const blindLiqBy = new Map(blindLiq.map((l) => [l.args.id!, short(l.args.liquidator!)]));
  const blindRows = [];
  for (let id = 0n; id < m; id++) {
    const [owner, collateral, debt, lastUpdateBlock, flagged] = await client.readContract({
      address: dep.market,
      abi: marketAbi,
      functionName: 'positionInfo',
      args: [id],
    });
    blindRows.push({
      id: String(id),
      name: short(owner),
      owner,
      collateralHandle: collateral,
      debtHandle: debt,
      flagged,
      lastUpdateBlock: String(lastUpdateBlock),
      liquidatedBy: blindLiqBy.get(id) ?? null,
    });
  }

  // Recent events, newest last.
  type Timed = DemoEvent & { block: bigint; index: number };
  const events: Timed[] = [];
  const at = (l: { blockNumber: bigint; logIndex: number }) => ({ block: l.blockNumber, index: l.logIndex });
  for (const l of pubLiq)
    events.push({
      side: 'public',
      kind: 'liquidated',
      text: `${short(l.args.liquidator!)} liquidated ${short(l.args.owner!)}: repaid ${money(l.args.debtRepaid!, 6)}, took ${(Number(l.args.collateralSeized!) / 1e6).toFixed(2)} BNB.`,
      ...at(l),
    });
  for (const l of await logs(dep.blindSweep, ev.sweepFinalized))
    events.push({
      side: 'blind',
      kind: 'sweep',
      text:
        l.args.pick === 255
          ? `Sweep ${String(l.args.requestId)}: NONE. No unhealthy position in the window.`
          : `Sweep ${String(l.args.requestId)}: position #${String(l.args.positionId)} unhealthy${l.args.flagged ? ', flagged' : ' (stale, ignored)'}.`,
      ...at(l),
    });
  for (const l of await logs(dep.auction, ev.opened))
    events.push({
      side: 'blind',
      kind: 'open',
      text: `Auction ${String(l.args.auctionId)} opened for #${String(l.args.positionId)}.`,
      ...at(l),
    });
  for (const l of await logs(dep.auction, ev.bid))
    events.push({
      side: 'blind',
      kind: 'bid',
      text: `${short(l.args.bidder!)} placed a sealed bid in auction ${String(l.args.auctionId)}.`,
      ...at(l),
    });
  for (const l of await logs(dep.auction, ev.won))
    events.push({
      side: 'blind',
      kind: 'reveal',
      text: `Auction ${String(l.args.auctionId)} revealed: winner ${short(l.args.winner!)}, discount ${pct(l.args.discountBps!)}.`,
      ...at(l),
    });
  const settled = await logs(dep.auction, ev.settled);
  for (const l of settled)
    events.push({
      side: 'blind',
      kind: 'liquidated',
      text: `Auction ${String(l.args.auctionId)} settled by ${short(l.args.liquidator!)} at ${pct(l.args.discountBps!)}${l.args.fallbackPath ? ' (fallback)' : ''}.`,
      ...at(l),
    });
  events.sort((a, b) => (a.block === b.block ? a.index - b.index : a.block < b.block ? -1 : 1));

  const frame: Frame = {
    title: `Live on ${dep.chainId === 97 ? 'BSC testnet' : `chain ${String(dep.chainId)}`} · block ${String(block)}`,
    price: String(price),
    events: events.slice(-40).map(({ side, kind, text }) => ({ side, kind, text })),
    public: {
      positions: publicPositions.map((p) => ({
        name: short(p.owner),
        owner: p.owner,
        collateral: String(p.collateral),
        debt: String(p.debt),
        liquidationPrice: String(p.liquidationPrice),
        healthy: p.debt === 0n || p.liquidationPrice <= price,
        liquidatedBy: p.debt === 0n ? (pubLiqBy.get(p.owner.toLowerCase()) ?? null) : null,
      })),
      heatmap: {
        liquidatableNow: {
          positions: map.liquidatableNow.positions,
          debtAtRisk: String(map.liquidatableNow.debtAtRisk),
          hunterProfit: String(map.liquidatableNow.hunterProfit),
        },
        buckets: map.buckets.map((b) => ({
          priceHigh: String(b.priceHigh),
          priceLow: String(b.priceLow),
          positions: b.positions,
          debtAtRisk: String(b.debtAtRisk),
          hunterProfit: String(b.hunterProfit),
        })),
      },
    },
    blind: { positions: blindRows, flagged: blindRows.filter((r) => r.flagged).map((r) => r.id) },
  };
  return {
    frame,
    block,
    totals: {
      publicLiquidatedDebt: pubLiq.reduce((s, l) => s + l.args.debtRepaid!, 0n),
      blindDiscounts: settled.map((l) => l.args.discountBps!),
    },
  };
}
