import { Heatmap } from '@/components/Heatmap';
import { Status } from '@/components/Status';
import { type DemoEvent, type Frame, shortHandle, units, usd } from '@/lib/scenario';

function Events({ events }: { events: DemoEvent[] }) {
  if (events.length === 0) return <p className="muted small">No events yet. Step forward to crash the price.</p>;
  return (
    <ol className="events">
      {events.map((e, i) => (
        <li key={i} className={`ev ev-${e.kind}`}>
          {e.text}
        </li>
      ))}
    </ol>
  );
}

export function PublicPanel({ frame, live = false }: { frame: Frame; live?: boolean }) {
  const price = BigInt(frame.price);
  return (
    <section className="panel panel-public" aria-labelledby="pub-h">
      <header>
        <h2 id="pub-h">PublicLend</h2>
        <p className="muted">A transparent market. This is everything anyone can read on chain.</p>
      </header>

      <Heatmap frame={frame} />

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Borrower</th>
              <th className="num">Collateral</th>
              <th className="num">Debt</th>
              <th className="num">Liquidated below</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {frame.public.positions.map((p) => {
              const liq = BigInt(p.liquidationPrice);
              const close = !p.liquidatedBy && liq > 0n && price - liq < 40n * 10n ** 8n;
              return (
                <tr key={p.owner}>
                  <td>{p.name}</td>
                  <td className="num">{units(p.collateral, 6, 2)} BNB</td>
                  <td className="num">{usd(p.debt, 6)}</td>
                  <td className="num">{liq === 0n ? '–' : usd(p.liquidationPrice, 8, 2)}</td>
                  <td>
                    {p.liquidatedBy ? (
                      <Status kind="critical">liquidated by {p.liquidatedBy}</Status>
                    ) : close ? (
                      <Status kind="warning">within $40</Status>
                    ) : (
                      <Status kind="good">healthy</Status>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <h3>{live ? 'Recent events' : 'On chain this step'}</h3>
      <Events events={frame.events.filter((e) => e.side === 'public')} />
    </section>
  );
}

export function BlindPanel({ frame, live = false }: { frame: Frame; live?: boolean }) {
  const rows = frame.blind.positions;
  return (
    <section className="panel panel-blind" aria-labelledby="blind-h">
      <header>
        <h2 id="blind-h">BlindKeeper</h2>
        <p className="muted">The same borrowers in the confidential market. This is everything anyone can read.</p>
      </header>

      <figure className="heatmap heatmap-empty" aria-label="No map available">
        <figcaption>
          <span>Debt that becomes liquidatable as BNB falls</span>
        </figcaption>
        <div className="empty">
          <strong>Nothing to map.</strong>
          <span>
            Collateral and debt are ciphertexts. The only signal is a flag, and it appears when a position is already
            being liquidated.
          </span>
          <span className="muted">
            {rows.length} positions · {rows.filter((r) => r.liquidatedBy).length} liquidated ·{' '}
            {frame.blind.flagged.length} flagged now
          </span>
        </div>
      </figure>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Borrower</th>
              <th>Collateral</th>
              <th>Debt</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id}>
                <td>{p.id}</td>
                <td>{p.name}</td>
                <td>
                  <code title={p.collateralHandle}>{shortHandle(p.collateralHandle)}</code>
                </td>
                <td>
                  <code title={p.debtHandle}>{shortHandle(p.debtHandle)}</code>
                </td>
                <td>
                  {p.liquidatedBy ? (
                    <Status kind="critical">liquidated by {p.liquidatedBy}</Status>
                  ) : p.flagged ? (
                    <Status kind="warning">flagged</Status>
                  ) : (
                    <Status kind="neutral">unknown</Status>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3>{live ? 'Recent events' : 'On chain this step'}</h3>
      <Events events={frame.events.filter((e) => e.side === 'blind')} />
    </section>
  );
}
