'use client';

import { useState } from 'react';

import { type Frame, units, usd } from '@/lib/scenario';

/**
 * The hunter's map for PublicLend: debt that turns liquidatable in each $20 price band below the current price.
 * One series, so one hue and no legend. Each row is a band; hover a row for its numbers.
 */
export function Heatmap({ frame }: { frame: Frame }) {
  const { buckets, liquidatableNow } = frame.public.heatmap;
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...buckets.map((b) => Number(BigInt(b.debtAtRisk))));

  return (
    <figure className="heatmap" aria-label="Debt at risk by price band">
      <figcaption>
        <span>Debt that becomes liquidatable as BNB falls</span>
        <span className="muted">
          now: {liquidatableNow.positions === 0 ? 'none' : usd(liquidatableNow.debtAtRisk, 6)}
        </span>
      </figcaption>
      <div className="hm-rows" onMouseLeave={() => setHover(null)}>
        {buckets.map((b, i) => {
          const debt = Number(BigInt(b.debtAtRisk));
          const width = debt === 0 ? 0 : Math.max(1.5, (debt / max) * 100);
          return (
            <div
              key={b.priceHigh}
              className={`hm-row${hover === i ? ' is-hover' : ''}`}
              onMouseEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              tabIndex={0}
            >
              <span className="hm-label">
                {units(b.priceLow, 8)}–{units(b.priceHigh, 8)}
              </span>
              <span className="hm-track">{debt > 0 && <span className="hm-bar" style={{ width: `${width}%` }} />}</span>
              <span className="hm-value">{debt > 0 ? usd(b.debtAtRisk, 6) : ''}</span>
              {hover === i && (
                <span className="tooltip" role="status">
                  <strong>
                    {usd(b.priceLow, 8)} – {usd(b.priceHigh, 8)}
                  </strong>
                  <span>
                    {b.positions} position{b.positions === 1 ? '' : 's'} · {usd(b.debtAtRisk, 6)} debt
                  </span>
                  <span>hunter profit at 8%: {usd(b.hunterProfit, 6)}</span>
                </span>
              )}
            </div>
          );
        })}
      </div>
    </figure>
  );
}
