import path from 'node:path';
import { agentDiscoveryHeaders } from '@bdbrown4/agentgate';
import { gateway } from './agentgate.config';

// Pin the Turbopack workspace root to this example. Without this, Turbopack
// walks up to the agentgate repo root (it has its own lockfile) and treats
// the library's src/middleware.ts as this app's Next middleware entry.
const nextConfig = {
  turbopack: {
    root: path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  },

  // Discovery headers on the host homepage: Link entries for the guides,
  // catalog and Markdown alternative the gateway actually serves.
  async headers() {
    const discovery = agentDiscoveryHeaders(gateway);
    const headers = [
      discovery.link ? { key: 'Link', value: discovery.link } : undefined,
      discovery.vary ? { key: 'Vary', value: discovery.vary } : undefined,
    ].filter((header): header is { key: string; value: string } => Boolean(header));
    return headers.length ? [{ source: '/', headers }] : [];
  },
};

export default nextConfig;
