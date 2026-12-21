/** Shape of public/scenario.json, written by `npm run record:demo` in the repo root. Bigints arrive as strings. */

export interface PublicRow {
  name: string;
  owner: string;
  collateral: string;
  debt: string;
  liquidationPrice: string;
  healthy: boolean;
  liquidatedBy: string | null;
}

export interface Bucket {
  priceHigh: string;
  priceLow: string;
  positions: number;
  debtAtRisk: string;
  hunterProfit: string;
}

export interface BlindRow {
  id: string;
  name: string;
  owner: string;
  collateralHandle: string;
  debtHandle: string;
  flagged: boolean;
  lastUpdateBlock: string;
  liquidatedBy: string | null;
}

export interface DemoEvent {
  side: 'public' | 'blind';
  kind: string;
  text: string;
}

export interface Frame {
  title: string;
  price: string;
  events: DemoEvent[];
  public: {
    positions: PublicRow[];
    heatmap: {
      liquidatableNow: { positions: number; debtAtRisk: string; hunterProfit: string };
      buckets: Bucket[];
    };
  };
  blind: { positions: BlindRow[]; flagged: string[] };
}

export interface Scenario {
  generatedAt: string;
  params: {
    ltBps: number;
    collateralPerBorrower: string;
    publicDiscountBps: number;
    bots: { name: string; strategy: string }[];
  };
  frames: Frame[];
  summary: { hunterBnb: string; liquidators: { name: string; strategy: string; cbnb: string }[] };
}

/** Fixed-point string -> display, e.g. units("4700000000", 6) = "4,700". */
export function units(v: string | bigint, decimals: number, digits = 0): string {
  const n = Number(BigInt(v)) / 10 ** decimals;
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export const usd = (v: string | bigint, decimals: number, digits = 0) => `$${units(v, decimals, digits)}`;

export const shortHandle = (h: string) => `${h.slice(0, 8)}…${h.slice(-6)}`;
