'use client';

import { useEffect, useMemo, useState } from 'react';

import { BlindPanel, PublicPanel } from '@/components/Panels';
import { Status } from '@/components/Status';
import { DEFAULT_RPC, type Deployment, type LiveTotals, readLive } from '@/lib/live';
import { type Frame, type Scenario, usd } from '@/lib/scenario';
import data from '@/public/scenario.json';

const scenario = data as unknown as Scenario;
const frames = scenario.frames;

const LEAKS: [string, boolean | null, boolean][] = [
  ['Who has a position', true, true],
  ['Collateral and debt of each position', true, false],
  ['Exact price that liquidates each position', true, false],
  ['Which positions are close to liquidation', true, false],
  ['That a position is being liquidated, and when', true, true],
  ['Liquidators’ losing bids', null, false],
  ['Winning liquidator and discount', true, true],
];

export default function Page() {
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [deployment, setDeployment] = useState<Deployment | null>(null);
  const [mode, setMode] = useState<'replay' | 'live'>('replay');
  const [live, setLive] = useState<{ frame: Frame; totals: LiveTotals; block: bigint } | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);

  useEffect(() => {
    fetch('deployment.json')
      .then((r) => (r.ok ? (r.json() as Promise<Deployment>) : null))
      .then(setDeployment)
      .catch(() => setDeployment(null));
  }, []);

  useEffect(() => {
    if (mode !== 'live' || deployment === null) return;
    let stop = false;
    const rpc = process.env.NEXT_PUBLIC_BSC_TESTNET_RPC_URL ?? DEFAULT_RPC;
    const poll = async () => {
      try {
        const r = await readLive(deployment, rpc);
        if (!stop) {
          setLive(r);
          setLiveError(null);
        }
      } catch (e) {
        if (!stop) setLiveError(String(e).split('\n')[0]);
      }
      if (!stop) setTimeout(poll, 6000);
    };
    void poll();
    return () => {
      stop = true;
    };
  }, [mode, deployment]);

  const isLive = mode === 'live' && live !== null;
  const frame = isLive ? live.frame : frames[step];

  useEffect(() => {
    if (!playing) return;
    if (step >= frames.length - 1) {
      setPlaying(false);
      return;
    }
    const t = setTimeout(() => setStep((s) => s + 1), 2600);
    return () => clearTimeout(t);
  }, [playing, step]);

  const totals = useMemo(() => {
    // Liquidated debt up to this step, priced with PublicLend's identical (public) debts.
    const last = frames[step];
    const liquidated = last.public.positions.filter((p) => p.liquidatedBy);
    const debts = frames[0].public.positions;
    const debtOf = (owner: string) => BigInt(debts.find((d) => d.owner === owner)?.debt ?? '0');
    const total = liquidated.reduce((s, p) => s + debtOf(p.owner), 0n);
    const reveals = frames
      .slice(0, step + 1)
      .flatMap((f) => f.events)
      .filter((e) => e.kind === 'reveal')
      .map((e) => /discount (\d+\.\d+)%/.exec(e.text)?.[1])
      .filter((x): x is string => x !== undefined)
      .map(Number);
    const avgBid = reveals.length ? reveals.reduce((a, b) => a + b, 0) / reveals.length : null;
    return { count: liquidated.length, total, avgBid };
  }, [step]);

  let hunterTake = (totals.total * 8n) / 100n;
  let auctionTake = totals.avgBid === null ? null : (Number(totals.total) * totals.avgBid) / 100;
  let avgBid = totals.avgBid;
  let liquidatedCount = String(totals.count);
  if (isLive) {
    const d = live.totals.blindDiscounts;
    hunterTake = (live.totals.publicLiquidatedDebt * 8n) / 100n;
    auctionTake = null; // BlindKeeper debts are encrypted; only the winning discount is public
    avgBid = d.length ? d.reduce((a, b) => a + b, 0) / d.length / 100 : null;
    const pub = frame.public.positions.filter((p) => p.liquidatedBy).length;
    const blind = frame.blind.positions.filter((p) => p.liquidatedBy).length;
    liquidatedCount = `${String(pub)} / ${String(blind)}`;
  }

  return (
    <main>
      <header className="top">
        <div>
          <h1>BlindKeeper</h1>
          <p className="lede">
            The same price crash hits two lending markets with the same six borrowers. In PublicLend, every liquidation
            price is public, so a hunter waits at each one. In BlindKeeper, positions are encrypted. BlindKeeper finds
            the unhealthy ones under FHE and sells them in a sealed-bid auction.
          </p>
        </div>
        <div className="modes">
          {deployment !== null && (
            <div className="toggle" role="group" aria-label="Data source">
              <button className={mode === 'replay' ? 'is-current' : ''} onClick={() => setMode('replay')}>
                Replay
              </button>
              <button className={mode === 'live' ? 'is-current' : ''} onClick={() => setMode('live')}>
                {deployment.chainId === 97 ? 'Live · BSC testnet' : 'Live · local node'}
              </button>
            </div>
          )}
          <p className="badge" title={isLive ? undefined : `Recorded ${scenario.generatedAt}`}>
            {mode === 'live'
              ? live === null
                ? (liveError ?? 'Reading BSC testnet…')
                : `Live · block ${String(live.block)}${liveError ? ' · retrying' : ''}`
              : 'Replay of a recorded run on the FHEVM mock'}
          </p>
        </div>
      </header>

      {!isLive && (
        <nav className="stepper" aria-label="Scenario steps">
          <button onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={step === 0}>
            ← Back
          </button>
          <ol>
            {frames.map((f, i) => (
              <li key={i}>
                <button
                  className={i === step ? 'is-current' : ''}
                  aria-current={i === step ? 'step' : undefined}
                  onClick={() => {
                    setPlaying(false);
                    setStep(i);
                  }}
                >
                  {usd(f.price, 8)}
                </button>
              </li>
            ))}
          </ol>
          <button
            onClick={() => setStep((s) => Math.min(frames.length - 1, s + 1))}
            disabled={step === frames.length - 1}
          >
            Next →
          </button>
          <button
            className="primary"
            onClick={() => {
              if (step === frames.length - 1) setStep(0);
              setPlaying((p) => !p);
            }}
          >
            {playing ? 'Pause' : 'Play crash'}
          </button>
        </nav>
      )}

      <h2 className="frame-title">{frame.title}</h2>

      <div className="split">
        <PublicPanel frame={frame} live={isLive} />
        <BlindPanel frame={frame} live={isLive} />
      </div>

      <section className="results" aria-label="Results so far">
        <div className="tile">
          <span className="muted">Positions liquidated</span>
          <strong>{liquidatedCount}</strong>
          <span className="muted small">
            {isLive ? 'PublicLend / BlindKeeper' : 'in each market, the same borrowers'}
          </span>
        </div>
        <div className="tile">
          <span className="muted">Liquidator’s cut, PublicLend</span>
          <strong>{usd(hunterTake, 6)}</strong>
          <span className="muted small">fixed 8% bonus, first hunter takes it</span>
        </div>
        <div className="tile">
          <span className="muted">Liquidator’s cut, BlindKeeper</span>
          <strong>
            {auctionTake !== null
              ? usd(BigInt(Math.round(auctionTake)), 6)
              : avgBid !== null
                ? `${avgBid.toFixed(2)}%`
                : '–'}
          </strong>
          <span className="muted small">
            {avgBid === null
              ? 'no auction yet'
              : isLive
                ? 'average winning sealed bid; the debts themselves stay encrypted'
                : `winning sealed bid ${avgBid.toFixed(2)}%, on the same debts`}
          </span>
        </div>
      </section>

      <section className="leaks" aria-labelledby="leaks-h">
        <h2 id="leaks-h">What an observer learns</h2>
        <table>
          <thead>
            <tr>
              <th>Fact</th>
              <th>PublicLend</th>
              <th>BlindKeeper</th>
            </tr>
          </thead>
          <tbody>
            {LEAKS.map(([fact, pub, blind]) => (
              <tr key={fact}>
                <td>{fact}</td>
                <td>
                  {pub === null ? (
                    <Status kind="neutral">no auction</Status>
                  ) : pub ? (
                    <Status kind="critical">public</Status>
                  ) : (
                    <Status kind="good">hidden</Status>
                  )}
                </td>
                <td>{blind ? <Status kind="critical">public</Status> : <Status kind="good">hidden</Status>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small">
          BlindKeeper’s claim: it never reveals an amount, a liquidation price or a losing bid. It does reveal which
          positions are flagged, and when. Decrypted values, ever: the sweep’s <code>pick</code>, the auction’s <code>minBid</code>{' '}
          and <code>winner</code>, and each user’s own balances.
        </p>
      </section>

      <footer className="muted small">
        Contracts and bots: <a href="https://github.com/RaceeyXo/blindkeeper">github.com/RaceeyXo/blindkeeper</a>. Built
        with Zama FHEVM for BNB Chain.
      </footer>
    </main>
  );
}
