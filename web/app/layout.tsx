import type { Metadata } from 'next';

import './globals.css';

export const metadata: Metadata = {
  title: 'BlindKeeper: confidential liquidations on BNB Chain',
  description: 'The same crash, two lending markets: one public, one encrypted with Zama FHEVM.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
