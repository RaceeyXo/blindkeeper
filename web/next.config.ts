import type { NextConfig } from 'next';

// Static export: the demo is plain files (out/), hostable anywhere.
const config: NextConfig = {
  output: 'export',
  images: { unoptimized: true },
};

export default config;
