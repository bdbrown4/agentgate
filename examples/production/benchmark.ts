/**
 * Latency budget benchmark for the production reference.
 *
 *   node --experimental-strip-types examples/production/benchmark.ts [iterations]
 *
 * Measures the same catalog search three ways:
 *   1. upstream   - HTTP to the catalog service directly
 *   2. gateway    - one MCP tools/call through AgentGate (auth, scopes, audit)
 *   3. approval   - a write tool that needs a human approval (pending path)
 * and prints p50/p95/p99 plus the overhead over upstream.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCatalogService } from './catalog.ts';
import { createProductionGateway } from './gateway.ts';

const iterations = Number(process.argv[2] ?? 300);
const site = 'http://127.0.0.1:3400';

const catalog = await startCatalogService();
const dir = mkdtempSync(join(tmpdir(), 'agentgate-benchmark-'));
const { gateway, audit } = createProductionGateway({
  statePath: join(dir, 'state.db'),
  auditDir: join(dir, 'audit'),
  tenants: [
    {
      id: 'acme',
      name: 'Acme',
      assistants: [{ key: 'benchmark-key', name: 'benchmark-bot', scopes: ['catalog:read', 'quotes:read'] }],
    },
  ],
  catalogUrl: catalog.url,
  deliverAudit: async () => {},
  rateLimit: { max: 1_000_000, windowMs: 60_000 },
});

const call = async (name: string, args: Record<string, unknown>) => {
  const response = await gateway.handle(
    new Request(`${site}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer benchmark-key' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  if (response.status !== 200) throw new Error(`unexpected status ${response.status}`);
  await response.json();
};

const time = async (run: () => Promise<void>, count: number): Promise<number[]> => {
  for (let index = 0; index < 20; index += 1) await run(); // warm up
  const samples: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const started = performance.now();
    await run();
    samples.push(performance.now() - started);
  }
  return samples;
};

const percentile = (values: number[], p: number): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};

const row = (label: string, samples: number[]) =>
  `${label.padEnd(10)} p50 ${percentile(samples, 50).toFixed(2).padStart(7)} ms   ` +
  `p95 ${percentile(samples, 95).toFixed(2).padStart(7)} ms   p99 ${percentile(samples, 99).toFixed(2).padStart(7)} ms`;

const upstream = await time(async () => {
  await (await fetch(`${catalog.url}/search?q=kettle`)).json();
}, iterations);
const throughGateway = await time(() => call('catalog_search', { query: 'kettle' }), iterations);
const approvalPending = await time(() => call('create_quote', { productId: 'kettle-01', quantity: 1 }), Math.min(iterations, 100));

console.log(`iterations: ${iterations} (approval path ${Math.min(iterations, 100)})`);
console.log(row('upstream', upstream));
console.log(row('gateway', throughGateway));
console.log(row('approval', approvalPending));
const overhead =
  percentile(throughGateway, 50) - percentile(upstream, 50);
console.log(`gateway overhead over upstream (p50): ${overhead.toFixed(2)} ms`);
console.log(`upstream handler time accounted by the service: ${catalog.stats().handlerMs.toFixed(1)} ms over ${catalog.stats().requests} requests`);

await audit.close();
await catalog.close();
