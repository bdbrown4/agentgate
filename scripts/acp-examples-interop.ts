// ── ACP interop: our wire responses vs the protocol's official examples ──
// The ACP repo publishes example payloads (examples.agentic_checkout.json).
// This script drives our real ACP surface over HTTP and checks that every
// field the official examples carry is present, with a compatible JSON type,
// in our responses. It is a shape check against an independent artifact -
// not an endorsement claim: it prints exactly what matched and what did not.
//
// Usage: node --experimental-strip-types scripts/acp-examples-interop.ts
// Writes the report to C:/dev/agentgate-evidence/v2/payments/interop/acp-examples-report.json

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createAgentGateway } from '../sdks/typescript/src/gateway.ts';
import { MemoryStore } from '../sdks/typescript/src/state.ts';
import { OperationJournal } from '../sdks/typescript/src/operations.ts';
import { ToolPolicy } from '../sdks/typescript/src/policy.ts';
import { PaymentsEngine } from '../sdks/typescript/src/payments/engine.ts';
import { SandboxMethod } from '../sdks/typescript/src/payments/sandbox.ts';
import { mountAcp, sandboxAcpMerchant, ACP_SNAPSHOT } from '../sdks/typescript/src/payments/acp.ts';
import { money, moneyFormat } from '../sdks/typescript/src/payments/money.ts';
import type { PaymentReceipt } from '../sdks/typescript/src/payments/contracts.ts';

const USD = moneyFormat('USD', 2);
const EXAMPLES = 'C:/dev/agentgate-evidence/v2/payments/interop/examples.agentic_checkout.json';
const OUT = 'C:/dev/agentgate-evidence/v2/payments/interop/acp-examples-report.json';

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/** Walk the official example; report keys we lack and type clashes. */
function compare(example: unknown, ours: unknown, path: string, missing: string[], mismatch: string[]): void {
  if (example !== null && typeof example === 'object' && !Array.isArray(example)) {
    if (ours === null || typeof ours !== 'object' || Array.isArray(ours)) {
      mismatch.push(`${path}: example is an object, ours is ${typeOf(ours)}`);
      return;
    }
    for (const [key, value] of Object.entries(example)) {
      const here = path ? `${path}.${key}` : key;
      if (!(key in (ours as Record<string, unknown>))) {
        missing.push(here);
        continue;
      }
      compare(value, (ours as Record<string, unknown>)[key], here, missing, mismatch);
    }
    return;
  }
  if (Array.isArray(example)) {
    if (!Array.isArray(ours)) {
      mismatch.push(`${path}: example is an array, ours is ${typeOf(ours)}`);
      return;
    }
    if (example.length && ours.length) compare(example[0], ours[0], `${path}[]`, missing, mismatch);
    return;
  }
  if (example !== null && ours !== null && typeof example !== typeof ours) {
    mismatch.push(`${path}: example is ${typeOf(example)}, ours is ${typeOf(ours)}`);
  }
}

async function main(): Promise<void> {
  const store = new MemoryStore();
  const sandbox = new SandboxMethod();
  const receipts = new Map<string, PaymentReceipt>();
  const gateway = createAgentGateway({
    site: { name: 'Shop Co', url: 'https://shop.example' },
    auth: { keys: [{ key: 'ben-key', name: 'ben', scopes: ['payments:read', 'payments:pay'] }] },
    mcp: { tools: [] },
    state: store,
  });
  const engine = new PaymentsEngine({
    store,
    journal: new OperationJournal({ store }),
    policy: new ToolPolicy([{ effect: 'allow', tool: '*' }]),
    host: {
      methods: [sandbox],
      receipts: { save: async (r) => { receipts.set(r.operationId, r); }, get: async (id) => receipts.get(id) },
    },
  });
  const merchant = sandboxAcpMerchant({
    name: 'Mentor Kitchen Supply',
    catalog: { widget: { name: 'Widget', price: money(1299, USD) } },
    tokenSecret: 'interop-secret',
  });
  mountAcp(gateway, { engine, merchant, store, method: () => 'sandbox' });

  const headers = { 'content-type': 'application/json', 'api-version': ACP_SNAPSHOT, authorization: 'Bearer ben-key' };
  const principalId = `key:${createHash('sha256').update('ben-key').digest('hex').slice(0, 8)}`;
  const post = async (path: string, body: unknown, idem: string) => {
    const res = await gateway.handle(new Request(`https://shop.example/checkout_sessions${path}`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': idem }, body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  const created = await post('', { line_items: [{ id: 'widget', quantity: 2 }], currency: 'USD', capabilities: {} }, 'create-1');
  const sessionId = String(created.body.id);
  const got = await gateway.handle(new Request(`https://shop.example/checkout_sessions/${sessionId}`, { headers }));
  const gotBody = await got.json() as Record<string, unknown>;
  const completed = await post(`/${sessionId}/complete`, { payment_data: { handler_id: 'sandbox_token', token: merchant.issueToken(principalId) } }, 'complete-1');
  const second = await post('', { line_items: [{ id: 'widget', quantity: 1 }], currency: 'USD', capabilities: {} }, 'create-2');
  const canceled = await post(`/${String(second.body.id)}/cancel`, {}, 'cancel-1');

  const examples = JSON.parse(readFileSync(EXAMPLES, 'utf8')) as Record<string, unknown>;
  const pairs: [string, unknown, unknown][] = [
    ['create_checkout_session_response', examples.create_checkout_session_response, created.body],
    ['get_checkout_session_response', examples.get_checkout_session_response, gotBody],
    ['complete_checkout_session_response', examples.complete_checkout_session_response, completed.body],
    ['cancel_checkout_session_response', examples.cancel_checkout_session_response, canceled.body],
  ];
  const report: Record<string, { status: number; missing: string[]; mismatch: string[] }> = {};
  const statuses: Record<string, number> = {
    create_checkout_session_response: created.status,
    get_checkout_session_response: got.status,
    complete_checkout_session_response: completed.status,
    cancel_checkout_session_response: canceled.status,
  };
  for (const [name, example, ours] of pairs) {
    const missing: string[] = [];
    const mismatch: string[] = [];
    compare(example, ours, '', missing, mismatch);
    report[name] = { status: statuses[name], missing, mismatch };
  }
  mkdirSync('C:/dev/agentgate-evidence/v2/payments/interop', { recursive: true });
  writeFileSync(OUT, JSON.stringify(report, null, 2));
  for (const [name, r] of Object.entries(report)) {
    console.log(`${name} (HTTP ${r.status})`);
    console.log(`  missing ${r.missing.length}: ${r.missing.join(', ') || '-'}`);
    console.log(`  type mismatches ${r.mismatch.length}: ${r.mismatch.join('; ') || '-'}`);
  }
  console.log(`report written to ${OUT}`);
  if (Object.values(report).some((r) => r.mismatch.length > 0 || r.status >= 400)) process.exitCode = 1;
}

await main();
