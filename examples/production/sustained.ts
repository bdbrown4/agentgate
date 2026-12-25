/**
 * Sustained-load benchmark for the production reference (E1).
 *
 *   node --experimental-strip-types examples/production/sustained.ts \
 *     --rate 100 --duration 1800 --warmup 300 --out run1.json
 *
 * Protocol (docs/archive/savant-execution-spec.md, E1): two gateway instances share one
 * real state store; after a five-minute warm-up, sustain `--rate` requests per
 * second for `--duration` seconds with 90% catalog searches and 10% quote
 * previews (which always wait for an approval), against a deterministic local
 * catalog service, and compare to the same backend directly. Gateway-added
 * latency is each request's gateway time minus the upstream wait it reports.
 * Raw per-request samples are written as JSON so every percentile can be
 * recomputed. Warm-up and outage windows are recorded separately, never mixed
 * into the measured samples.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, totalmem, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { startCatalogService } from './catalog.ts';
import { createProductionGateway } from './gateway.ts';

const flag = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
};
const number = (name: string, fallback: number): number => {
  const value = flag(name);
  return value === undefined ? fallback : Number(value);
};

const rate = number('rate', 100);
const durationS = number('duration', 1800);
const warmupS = number('warmup', 300);
const concurrency = number('concurrency', 32);
const outPath = flag('out');
const site = 'http://127.0.0.1:3400';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const catalog = await startCatalogService();
const dir = mkdtempSync(join(tmpdir(), 'agentgate-sustained-'));
const statePath = join(dir, 'state.db');
// Two gateway instances over the same state store, as the protocol requires.
const instances = [0, 1].map((index) =>
  createProductionGateway({
    statePath,
    auditDir: join(dir, `audit-${index}`),
    tenants: [
      {
        id: 'acme',
        name: 'Acme',
        assistants: [{ key: 'sustained-key', name: 'load-bot', scopes: ['catalog:read', 'quotes:read'] }],
      },
    ],
    catalogUrl: catalog.url,
    deliverAudit: async () => {},
    rateLimit: { max: 10_000_000, windowMs: 60_000 },
  }),
);
let nextInstance = 0;
const gateway = () => instances[nextInstance++ % instances.length].gateway;

interface CallResult {
  elapsedMs: number;
  upstreamMs: number | null;
  approvalRequired: boolean;
}

const call = async (name: string, args: Record<string, unknown>): Promise<CallResult> => {
  const started = performance.now();
  const response = await gateway().handle(
    new Request(`${site}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sustained-key' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  const elapsedMs = performance.now() - started;
  if (response.status !== 200) throw new Error(`status ${response.status}`);
  const payload = (await response.json()) as {
    error?: { message?: string };
    result?: { isError?: boolean; structuredContent?: { upstreamMs?: number; approval?: unknown } };
  };
  // A tool that failed is an unexpected error even though HTTP returned 200 -
  // except an approval-required quote preview, which is this harness's expected
  // 10% traffic (see the header) and is identified by the approval payload.
  if (payload.error) throw new Error(`rpc error: ${payload.error.message ?? 'unknown'}`);
  const approvalRequired = Boolean(payload.result?.structuredContent?.approval);
  if (payload.result?.isError && !approvalRequired) throw new Error(`tool error: ${name}`);
  const upstreamMs = payload.result?.structuredContent?.upstreamMs;
  return { elapsedMs, upstreamMs: typeof upstreamMs === 'number' ? upstreamMs : null, approvalRequired };
};

const percentile = (values: number[], p: number): number => {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};

interface LoadResult {
  samples: number[]; // [elapsedMs, addedMs, kind 0=search|1=quote, ok 0|1]
  searches: number[];
  added: number[];
  quotes: number[];
  errors: number;
  dispatched: number;
  achievedRate: number;
  completedInWindow: number;
  wallMs: number;
}

/** Fixed-rate dispatch with bounded concurrency; 9 of every 10 requests search. */
async function runLoad(kind: 'mixed' | 'upstream', seconds: number, record: boolean): Promise<LoadResult> {
  const interval = 1000 / rate;
  const wallMs = seconds * 1000;
  const samples: number[] = [];
  const searches: number[] = [];
  const added: number[] = [];
  const quotes: number[] = [];
  const inFlight = new Set<Promise<void>>();
  const completedAt: number[] = [];
  let errors = 0;
  let dispatched = 0;
  let index = 0;
  const started = performance.now();
  const total = Math.round(seconds * rate);

  const task = async (isQuote: boolean): Promise<void> => {
    const begun = performance.now();
    try {
      let elapsed: number;
      let upstreamMs: number | null = null;
      if (isQuote) {
        elapsed = (await call('create_quote', { productId: 'kettle-01', quantity: 1 })).elapsedMs;
      } else if (kind === 'upstream') {
        const startedAt = performance.now();
        await (await fetch(`${catalog.url}/search?q=kettle`)).json();
        elapsed = performance.now() - startedAt;
      } else {
        const result = await call('catalog_search', { query: 'kettle' });
        elapsed = result.elapsedMs;
        upstreamMs = result.upstreamMs;
      }
      if (record) {
        const addedMs = upstreamMs === null ? Number.NaN : Math.max(0, elapsed - upstreamMs);
        samples.push(performance.now() - begun, addedMs, isQuote ? 1 : 0, 1);
        if (isQuote) quotes.push(elapsed);
        else {
          searches.push(elapsed);
          added.push(addedMs);
        }
      }
    } catch {
      errors += 1;
      if (record) samples.push(performance.now() - begun, Number.NaN, isQuote ? 1 : 0, 0);
    } finally {
      completedAt.push(performance.now() - started);
    }
  };

  // Open-loop schedule: every tick due at an absolute time is dispatched, so
  // a stall is repaid as debt instead of silently dropping load. If
  // concurrency stays saturated the debt cannot be repaid before the window
  // closes, and the achieved-rate criterion fails - which is exactly what it
  // should measure. The old loop dispatched at most one tick per iteration
  // and reset the schedule after a >1s stall, so it lost load invisibly.
  while (dispatched < total && performance.now() - started < wallMs + 250) {
    const due = Math.min(total, Math.floor((performance.now() - started) / interval) + 1);
    while (dispatched < due && inFlight.size < concurrency) {
      const isQuote = index % 10 === 0;
      index += 1;
      dispatched += 1;
      const pending: Promise<void> = task(isQuote).finally(() => inFlight.delete(pending));
      inFlight.add(pending);
    }
    if (dispatched < due) {
      await Promise.race(inFlight); // saturated: wait for a slot
    } else if (dispatched < total) {
      const wait = started + dispatched * interval - performance.now();
      if (wait > 0) await sleep(Math.min(wait, 5));
    }
  }
  await Promise.all(inFlight);
  const wall = performance.now() - started;
  return {
    samples,
    searches,
    added,
    quotes,
    errors,
    dispatched,
    achievedRate: (dispatched / wall) * 1000,
    completedInWindow: completedAt.filter((at) => at <= wallMs).length,
    wallMs: wall,
  };
}

const profile = {
  platform: `${platform()} ${release()}`,
  cpus: cpus().map((cpu) => cpu.model),
  cpuCount: cpus().length,
  totalMemoryGb: Number((totalmem() / 1e9).toFixed(1)),
  node: process.version,
  note: 'Shared developer workstation; two gateway instances, catalog and load generator all run on this machine.',
};

console.log(`rate ${rate}/s for ${durationS}s (warm-up ${warmupS}s, concurrency ${concurrency}, 2 gateway instances)`);

// Direct-backend comparison: search requests at the same rate, same catalog.
const upstream = await runLoad('upstream', 30, true);

// Warm-up at the full mixed rate, samples discarded and reported separately.
await runLoad('mixed', warmupS, false);

const measured = await runLoad('mixed', durationS, true);
// Memory after the measured phase. Capturing it before the load would report
// startup memory under a misleading name.
const memory = process.memoryUsage();

const addedP95 = percentile(measured.added, 95);
const errorRate = measured.errors / Math.max(1, measured.dispatched);
const summary = {
  profile,
  protocol: { rate, durationS, warmupS, concurrency, mix: '90% catalog_search, 10% create_quote (approval-pending)', instances: instances.length },
  excludedWindows: {
    warmup: { seconds: warmupS, note: 'Full mixed rate; samples discarded.' },
    plannedOutages: [] as string[],
  },
  upstreamDirect: {
    p50: percentile(upstream.searches, 50),
    p95: percentile(upstream.searches, 95),
    p99: percentile(upstream.searches, 99),
    count: upstream.searches.length,
    errors: upstream.errors,
  },
  gateway: {
    p50: percentile(measured.searches, 50),
    p95: percentile(measured.searches, 95),
    p99: percentile(measured.searches, 99),
    addedP50: percentile(measured.added, 50),
    addedP95,
    addedP99: percentile(measured.added, 99),
    quoteP50: percentile(measured.quotes, 50),
    quoteP95: percentile(measured.quotes, 95),
    count: measured.searches.length + measured.quotes.length,
    searchCount: measured.searches.length,
    quoteCount: measured.quotes.length,
    errors: measured.errors,
    errorRate,
    dispatched: measured.dispatched,
    scheduled: durationS * rate,
    achievedRate: Number(measured.achievedRate.toFixed(1)),
    wallSec: Number((measured.wallMs / 1000).toFixed(1)),
    memoryAtEnd: {
      rssMb: Number((memory.rss / 1e6).toFixed(1)),
      heapUsedMb: Number((memory.heapUsed / 1e6).toFixed(1)),
    },
  },
  criteria: {
    addedP95AtMost50ms: addedP95 <= 50,
    unexpectedErrorRateBelow0_1pct: errorRate < 0.001,
    // The offered load must equal the schedule (100/s x 30 min). achievedRate
    // (dispatched / wall) includes the final drain and can never reach 100 by
    // construction, so it is reported for transparency but not judged.
    achievedFullRate: measured.dispatched >= durationS * rate,
    // Real sustained throughput: requests finished inside the window, not
    // merely dispatched by the drain that follows it.
    achievedRateAtLeast98pct: measured.completedInWindow >= durationS * rate * 0.98,
  },
  upstreamHandlerMs: Number(catalog.stats().handlerMs.toFixed(1)),
  upstreamHandlerRequests: catalog.stats().requests,
};

console.log(`upstream   p50 ${summary.upstreamDirect.p50.toFixed(2)}  p95 ${summary.upstreamDirect.p95.toFixed(2)}  p99 ${summary.upstreamDirect.p99.toFixed(2)} ms`);
console.log(`gateway    p50 ${summary.gateway.p50.toFixed(2)}  p95 ${summary.gateway.p95.toFixed(2)}  p99 ${summary.gateway.p99.toFixed(2)} ms  (quote p95 ${summary.gateway.quoteP95.toFixed(2)})`);
console.log(`added      p50 ${summary.gateway.addedP50.toFixed(2)}  p95 ${addedP95.toFixed(2)}  p99 ${summary.gateway.addedP99.toFixed(2)} ms  (limit 50)`);
console.log(`achieved ${summary.gateway.achievedRate}/s (${summary.gateway.dispatched}/${summary.gateway.scheduled} scheduled), errors ${summary.gateway.errors} of ${summary.gateway.dispatched} (rate ${(errorRate * 100).toFixed(3)}%)`);
console.log(`rss ${summary.gateway.memoryAtEnd.rssMb} MB, heap ${summary.gateway.memoryAtEnd.heapUsedMb} MB`);
console.log(`criteria: ${JSON.stringify(summary.criteria)}`);

if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify({ summary, samples: measured.samples }));
  console.log(`raw samples written to ${outPath}`);
}

for (const instance of instances) await instance.audit.close();
await catalog.close();
