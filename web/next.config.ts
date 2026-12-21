import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NextConfig } from 'next';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

// Static export: the demo is plain files (out/), hostable anywhere.
// Turbopack root is the repo, so live mode can reuse bots/hunter/heatmap.ts.
const config: NextConfig = {
  output: 'export',
  images: { unoptimized: true },
  turbopack: { root: repoRoot },
};

export default config;
