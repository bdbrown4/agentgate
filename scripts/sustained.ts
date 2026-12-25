// ── Sustained load: two gateway instances, one shared Redis store ────
//
//   node --experimental-strip-types scripts/sustained.ts
//
// Env: WARMUP_S=300 MEASURE_S=1800 RATE=100 OUT=path/run.json
//
// Measures the latency the gateway ADDS over the tool handler itself:
// p95(request) - p95(handler), plus error rate. Both instances share one
// real Redis store; the tool is deterministic and local.

import { createClient } from 'redis';
import { performance } from 'node:perf_hooks';
import { writeFileSync } from 'node:fs';
import { createAgentGateway } from '../sdks/typescript/src/gateway.ts';
import { createRedisStore } from '../sdks/typescript/src/state/redis.ts';

const WARMUP_S = Number(process.env.WARMUP_S ?? 300);
const MEASURE_S = Number(process.env.MEASURE_S ?? 1800);
const RATE = Number(process.env.RATE ?? 100);
const OUT = process.env.OUT ?? 'sustained.json';

const client = await createClient({ url: 'redis://127.0.0.1:6399' }).connect();
const store = createRedisStore(client);

const handlerTimes: number[] = [];
const makeGateway = () => {
  const gateway = createAgentGateway({
    site: { name: 'Bench Co', url: 'https://bench.example' },
    auth: { keys: [{ key: 'bench-key', name: 'bench', scopes: ['bench:run'] }] },
    state: store,
  });
  gateway.use({
    name: 'bench-tool',
    setup(api) {
      api.tool({
        name: 'echo',
        description: 'Deterministic local echo.',
        scopes: ['bench:run'],
        inputSchema: { type: 'object', properties: { i: { type: 'number' } } },
        async handler(args) {
          const t0 = performance.now();
          const text = `echo ${String(args.i)}`;
          handlerTimes.push(performance.now() - t0);
          return { content: [{ type: 'text', text }] };
        },
      });
    },
  });
  return gateway;
};

const instances = [makeGateway(), makeGateway()];
const auth = { authorization: 'Bearer bench-key' };
const call = (gateway: ReturnType<typeof makeGateway>, i: number) =>
  gateway.handle(new Request('https://bench.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...auth },
    body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'echo', arguments: { i } } }),
  }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};

// Warm-up: the same rate, discarded.
const warmUntil = performance.now() + WARMUP_S * 1000;
let i = 0;
while (performance.now() < warmUntil) {
  const target = performance.now() + ((i % RATE) / RATE) * 1000;
  await Promise.all([call(instances[0], i), call(instances[1], i)]);
  i += 2;
  await sleep(Math.max(0, target - performance.now()));
}
handlerTimes.length = 0;

// Measurement: keep RATE req/s across both instances for MEASURE_S.
// Open-loop schedule: every request due at an absolute time is dispatched,
// so a stall becomes debt instead of silently lost load. Batching the due
// requests per wake is what makes RATE reachable - a single dispatch per
// timer wake caps at the OS timer granularity (~64/s on Windows).
const latencies: number[] = [];
const lateness: number[] = [];
const completedAt: number[] = [];
let errors = 0;
let sent = 0;
const start = performance.now();
const end = start + MEASURE_S * 1000;
const interval = 1000 / RATE;
const inFlight = new Set<Promise<void>>();
const concurrency = 64;

const send = (i: number, scheduledAt: number): Promise<void> => {
  const gateway = instances[i % 2];
  const t0 = performance.now();
  lateness.push(t0 - scheduledAt);
  const pending = (async () => {
    try {
      const res = await call(gateway, i);
      const body = await res.json();
      if (res.status !== 200 || body.error) errors += 1;
      else { latencies.push(performance.now() - t0); completedAt.push(performance.now() - start); }
    } catch { errors += 1; }
  })().finally(() => inFlight.delete(pending));
  inFlight.add(pending);
  return pending;
};

while (sent * interval < MEASURE_S * 1000) {
  const due = Math.min(Math.floor((performance.now() - start) / interval) + 1, MEASURE_S * RATE);
  while (sent < due && inFlight.size < concurrency) {
    send(sent, start + sent * interval);
    sent += 1;
  }
  if (sent < due) await Promise.race(inFlight);
  else await sleep(1);
}
await Promise.all(inFlight);

// Achieved throughput: completions inside the measured window, per second.
const buckets = new Array(MEASURE_S).fill(0);
for (const at of completedAt) {
  const second = Math.min(MEASURE_S - 1, Math.floor(at / 1000));
  buckets[second] += 1;
}

const added = latencies.map((value, index) => Math.max(0, value - (handlerTimes[index] ?? 0)));
const result = {
  at: new Date().toISOString(),
  store: 'redis 127.0.0.1:6399',
  instances: 2,
  warmupSeconds: WARMUP_S,
  measureSeconds: MEASURE_S,
  targetRate: RATE,
  requests: sent,
  ok: latencies.length,
  errors,
  errorRate: sent ? errors / sent : 0,
  achievedRate: completedAt.length / MEASURE_S,
  minPerSecond: Math.min(...buckets),
  p50PerSecond: pct(buckets, 50),
  gateway: { p50: pct(latencies, 50), p95: pct(latencies, 95), p99: pct(latencies, 99) },
  latenessP95: pct(lateness, 95),
  handlerP95: pct(handlerTimes, 95),
  addedP95: pct(added, 95),
  thresholdAddedP95: 50,
  passAddedP95: pct(added, 95) <= 50,
  passErrorRate: sent ? errors / sent < 0.001 : false,
  passAchievedRate: completedAt.length / MEASURE_S >= RATE * 0.98,
};
writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
await client.quit();
