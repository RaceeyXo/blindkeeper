/** Status chips: color plus icon plus label, never color alone. */
export function Status({
  kind,
  children,
}: {
  kind: 'good' | 'warning' | 'critical' | 'neutral';
  children: React.ReactNode;
}) {
  const icon = { good: '●', warning: '▲', critical: '✕', neutral: '○' }[kind];
  return (
    <span className={`status status-${kind}`}>
      <span aria-hidden="true">{icon}</span> {children}
    </span>
  );
}
