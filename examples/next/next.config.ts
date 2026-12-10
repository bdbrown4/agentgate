import path from 'node:path';

// Pin the Turbopack workspace root to this example. Without this, Turbopack
// walks up to the agentgate repo root (it has its own lockfile) and treats
// the library's src/middleware.ts as this app's Next middleware entry.
const nextConfig = {
  turbopack: {
    root: path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  },
};

export default nextConfig;
