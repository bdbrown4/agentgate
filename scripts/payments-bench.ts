// ── Payment benchmark: authorization, budget, journal, receipts, replay ──
//
//   node --experimental-strip-types scripts/payments-bench.ts [iterations]
//
// Same percentile/threshold rules as the Set D sustained harness: added
// latency p95 <= 50 ms and error rate < 0.1% per scenario. Raw per-request
// measurements are kept as JSONL next to the summary.

import { performance } from 'node:perf_hooks';
import { writeFileSync, mkdirSync } from 'node:fs';
import { MemoryStore } from '../sdks/typescript/src/state.ts';
import { OperationJournal } from '../sdks/typescript/src/operations.ts';
import { ToolPolicy } from '../sdks/typescript/src/policy.ts';
import { money, moneyFormat } from '../sdks/typescript/src/payments/money.ts';
import { SpendBudget } from '../sdks/typescript/src/payments/budget.ts';
import { PaymentsEngine } from '../sdks/typescript/src/payments/engine.ts';
import { SandboxMethod } from '../sdks/typescript/src/payments/sandbox.ts';
import type { PaymentReceipt } from '../sdks/typescript/src/payments/contracts.ts';
import type { Principal } from '../sdks/typescript/src/types.ts';

const USD = moneyFormat('USD', 2);
const N = Number(process.argv[2] ?? 200);
const OUT_DIR = process.env.OUT_DIR ?? 'C:/dev/agentgate-evidence/v2/payments/bench';

const store = new MemoryStore();
const sandbox = new SandboxMethod();
const receipts = new Map<string, PaymentReceipt>();
const journal = new OperationJournal({ store });
const budget = new SpendBudget({ store, limits: [{ currency: 'USD', decimals: 2, perWindow: 1_000_000 }] });
const engine = new PaymentsEngine({
  store, journal, policy: new ToolPolicy([{ effect: 'allow', tool: '*' }]), budget,
  host: { methods: [sandbox], receipts: { save: async (r) => { receipts.set(r.operationId, r); }, get: async (id) => receipts.get(id) } },
});
const principal = { id: 'bench', name: 'bench', scopes: ['payments:pay'], anonymous: false } as unknown as Principal;

const pay = (key: string, action = 'tool:bench') => engine.pay({
  principal, action, merchant: 'Bench Co', items: [{ id: 'widget', quantity: 1, unit: money(1, USD) }],
  total: money(1, USD), idempotencyKey: key, tool: 'bench__pay', description: 'one widget',
});

const raw: { scenario: string; i: number; ms: number; ok: boolean; error?: string }[] = [];
const run = async (scenario: string, action: () => Promise<unknown>) => {
  const times: number[] = [];
  let errors = 0;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    const s = performance.now();
    let ok = true; let error: string | undefined;
    try { await action(); } catch (err) { ok = false; errors += 1; error = (err as Error).message.slice(0, 120); }
    const ms = performance.now() - s;
    times.push(ms);
    raw.push({ scenario, i, ms, ok, error });
  }
  const elapsed = (performance.now() - t0) / 1000;
  const sorted = [...times].sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
  return {
    scenario, iterations: N, errors, errorRate: errors / N,
    achievedThroughput: Number((N / elapsed).toFixed(1)),
    p50: Number(pct(50).toFixed(3)), p95: Number(pct(95).toFixed(3)), p99: Number(pct(99).toFixed(3)),
    passP95: pct(95) <= 50, passErrorRate: errors / N < 0.001,
  };
};

const results = [];
results.push(await run('authorize (sandbox capture)', async (i = raw.length) => {
  const outcome = await pay(`bench-${i}`);
  if (outcome.result !== 'paid') throw new Error(`unexpected ${outcome.result}`);
}));
const replayKey = 'bench-replay';
await pay(replayKey);
results.push(await run('replay recovery (already-paid)', async () => {
  const outcome = await pay(replayKey);
  if (outcome.result !== 'already-paid') throw new Error(`unexpected ${outcome.result}`);
}));
results.push(await run('budget reserve + settle', async (i = raw.length) => {
  const reservation = await budget.reserve({ id: `b-${i}`, principalId: 'bench', operationId: `op-${i}`, amount: money(1, USD) });
  await budget.settle(reservation.id);
}));
results.push(await run('journal read', async () => {
  await journal.get([...receipts.keys()][0]);
}));
results.push(await run('receipt lookup', async () => {
  const id = [...receipts.keys()][0];
  if (!(await Promise.resolve(receipts.get(id)))) throw new Error('no receipt');
}));

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(`${OUT_DIR}/payments-bench-raw.jsonl`, raw.map((r) => JSON.stringify(r)).join('\n') + '\n');
const summary = { at: new Date().toISOString(), iterations: N, scenarios: results, allPass: results.every((r) => r.passP95 && r.passErrorRate) };
writeFileSync(`${OUT_DIR}/payments-bench.json`, JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
process.exitCode = summary.allPass ? 0 : 1;
