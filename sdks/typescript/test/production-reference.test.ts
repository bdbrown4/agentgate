/**
 * E1: the production reference under examples/production, exercised for
 * real - OIDC human identity, per-tenant assistants sharing one state store
 * across two gateway instances, human approval, durable audit delivery with
 * backlog on collector failure, metrics, and the latency budget against the
 * upstream catalog service.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOidcVerifier } from '../../../examples/production/idp.ts';
import { startTestIdp } from '../../../examples/production/test-idp.ts';
import { startCatalogService } from '../../../examples/production/catalog.ts';
import { createProductionGateway, recordEvent } from '../../../examples/production/gateway.ts';
import { createAuditSink, type AuditRecord } from '../../../examples/production/audit-sink.ts';
import { counterValue, createMetrics, histogramStats, renderMetrics } from '../../../examples/production/metrics.ts';
import type { AuditEvent } from '../src/types.ts';

const site = 'http://127.0.0.1:3400';

const tenants = [
  {
    id: 'acme',
    name: 'Acme',
    assistants: [
      { key: 'acme-assistant-key', name: 'acme-bot', scopes: ['catalog:read', 'quotes:read'] },
    ],
  },
  {
    id: 'globex',
    name: 'Globex',
    assistants: [
      { key: 'globex-assistant-key', name: 'globex-bot', scopes: ['catalog:read', 'quotes:read'] },
    ],
  },
];

const workspace = () => mkdtempSync(join(tmpdir(), 'agentgate-production-'));

async function setup(options: { rateLimit?: { max: number; windowMs: number } } = {}) {
  const dir = workspace();
  const catalog = await startCatalogService();
  const idp = await startTestIdp();
  const verify = createOidcVerifier({
    issuer: idp.issuer,
    audience: idp.audience,
    jwksUrl: idp.jwksUrl,
  });
  const collected: AuditRecord[] = [];
  let collectorDown = false;
  const start = (statePath = join(dir, 'state.db'), auditDir = join(dir, 'audit')) =>
    createProductionGateway({
      statePath,
      auditDir,
      tenants,
      catalogUrl: catalog.url,
      verifyHuman: verify,
      deliverAudit: async (batch) => {
        if (collectorDown) throw new Error('collector unavailable');
        collected.push(...batch);
      },
      ...(options.rateLimit ? { rateLimit: options.rateLimit } : {}),
    });
  return {
    dir,
    catalog,
    idp,
    collected,
    start,
    setCollectorDown: (down: boolean) => {
      collectorDown = down;
    },
    close: async () => {
      await catalog.close();
      await idp.close();
    },
  };
}

const call = async (
  gateway: ReturnType<typeof createProductionGateway>['gateway'],
  key: string,
  name: string,
  args: Record<string, unknown>,
) => {
  const response = await gateway.handle(
    new Request(`${site}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  const body = (await response.json()) as {
    result?: { content: { text?: string }[] };
    error?: { message: string };
  };
  return { status: response.status, text: body.result?.content[0]?.text ?? '', error: body.error };
};

test('the OIDC verifier accepts a real signed token and rejects tampering, expiry and the wrong audience', async () => {
  const idp = await startTestIdp();
  try {
    const verify = createOidcVerifier({ issuer: idp.issuer, audience: idp.audience, jwksUrl: idp.jwksUrl });
    const good = idp.issue({ sub: 'user-1', email: 'ada@acme.example', tenant: 'acme' });
    const claims = await verify(good);
    assert.equal(claims.sub, 'user-1');
    assert.equal(claims.tenant, 'acme');

    const [header, payload, signature] = good.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'admin', iss: idp.issuer, aud: idp.audience })).toString('base64url');
    await assert.rejects(verify(`${header}.${forged}.${signature}`), /signature/i);

    await assert.rejects(verify(idp.issue({ sub: 'user-1' }, { expiresInSeconds: -30 })), /expired/i);
    await assert.rejects(verify(idp.issue({ sub: 'user-1' }, { audience: 'someone-else' })), /audience/i);
    await assert.rejects(verify('not-a-token'), /token/i);
    await assert.rejects(verify(`${header}.${payload}.`), /signature/i);
  } finally {
    await idp.close();
  }
});

test('two gateway instances share one state store: an approval decided on one authorizes the call on the other', async () => {
  const env = await setup();
  try {
    const statePath = join(env.dir, 'shared.db');
    const auditDir = join(env.dir, 'audit');
    const a = env.start(statePath, auditDir);
    const b = env.start(statePath, auditDir);

    // Instance A sees the pending approval.
    const first = await call(a.gateway, 'acme-assistant-key', 'create_quote', { productId: 'kettle-01', quantity: 2 });
    const id = /\/approvals\/([A-Za-z0-9_-]+)/.exec(first.text)?.[1];
    assert.ok(id, `no approval link in: ${first.text}`);

    // The human is authenticated by OIDC on instance B and decides there.
    const token = env.idp.issue({ sub: 'user-1', name: 'Ada', tenant: 'acme' });
    const page = await b.gateway.handle(
      new Request(`${site}/approvals/${id}`, { headers: { authorization: `Bearer ${token}` } }),
    );
    assert.equal(page.status, 200);
    const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())?.[1];
    assert.ok(csrf, 'approval page has no signed form token');
    const decided = await b.gateway.handle(
      new Request(`${site}/approvals/${id}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ csrf, decision: 'approve' }).toString(),
      }),
    );
    assert.equal(decided.status, 200);
    assert.match(await decided.text(), /granted/i);

    // The retry on instance A (a different process view of the same store) succeeds.
    const retried = await call(a.gateway, 'acme-assistant-key', 'create_quote', { productId: 'kettle-01', quantity: 2 });
    assert.match(retried.text, /Quote for 2 x kettle-01: \$68/);

    // And the approval is single-use: a second identical call asks again.
    const again = await call(a.gateway, 'acme-assistant-key', 'create_quote', { productId: 'kettle-01', quantity: 2 });
    assert.match(again.text, /approval/i);
    assert.doesNotMatch(again.text, /Quote for/);
  } finally {
    await env.close();
  }
});

test('a tenant approver cannot decide another tenant\'s approval', async () => {
  const env = await setup();
  try {
    const gw = env.start();
    const first = await call(gw.gateway, 'acme-assistant-key', 'create_quote', { productId: 'pan-12', quantity: 1 });
    const id = /\/approvals\/([A-Za-z0-9_-]+)/.exec(first.text)?.[1];
    assert.ok(id, `no approval link in: ${first.text}`);

    const globexToken = env.idp.issue({ sub: 'user-9', name: 'Grace', tenant: 'globex' });
    const page = await gw.gateway.handle(
      new Request(`${site}/approvals/${id}`, { headers: { authorization: `Bearer ${globexToken}` } }),
    );
    assert.equal(page.status, 404, 'other tenants cannot discover the approval');
    const missing = await gw.gateway.handle(
      new Request(`${site}/approvals/not-found`, { headers: { authorization: `Bearer ${globexToken}` } }),
    );
    assert.equal(missing.status, page.status);
    assert.equal(await page.text(), await missing.text());

    // The record is untouched: the acme human can still approve it.
    const acmeToken = env.idp.issue({ sub: 'user-1', name: 'Ada', tenant: 'acme' });
    const acmePage = await gw.gateway.handle(
      new Request(`${site}/approvals/${id}`, { headers: { authorization: `Bearer ${acmeToken}` } }),
    );
    assert.equal(acmePage.status, 200);
  } finally {
    await env.close();
  }
});

test('the rate limit is shared by both instances through the state store', async () => {
  const env = await setup({ rateLimit: { max: 3, windowMs: 60_000 } });
  try {
    const statePath = join(env.dir, 'shared.db');
    const auditDir = join(env.dir, 'audit');
    const a = env.start(statePath, auditDir);
    const b = env.start(statePath, auditDir);
    const statuses: number[] = [];
    statuses.push((await call(a.gateway, 'acme-assistant-key', 'catalog_search', { query: 'kettle' })).status);
    statuses.push((await call(b.gateway, 'acme-assistant-key', 'catalog_search', { query: 'pan' })).status);
    statuses.push((await call(a.gateway, 'acme-assistant-key', 'catalog_search', { query: 'board' })).status);
    statuses.push((await call(b.gateway, 'acme-assistant-key', 'catalog_search', { query: 'apron' })).status);
    assert.deepEqual(statuses, [200, 200, 200, 429]);
  } finally {
    await env.close();
  }
});

test('audit delivery is durable: a collector outage leaves a backlog that is delivered later, in order', async () => {
  const dir = workspace();
  const collected: AuditRecord[] = [];
  let down = true;
  const sink = createAuditSink({
    dir,
    deliver: async (batch) => {
      if (down) throw new Error('collector unavailable');
      collected.push(...batch);
    },
  });
  const event = (tool: string): AuditEvent => ({ type: 'tool_call', ts: new Date().toISOString(), tool, ok: true });
  sink.append(event('one'));
  sink.append(event('two'));
  await sink.flush();
  assert.equal(sink.backlog(), 2);
  assert.equal(collected.length, 0);

  down = false;
  await sink.flush();
  assert.equal(sink.backlog(), 0);
  assert.deepEqual(collected.map((record) => record.event.tool), ['one', 'two']);
  // Every record carries an id so the collector can deduplicate redelivery.
  assert.ok(collected.every((record) => typeof record.id === 'string' && record.id.length > 0));

  sink.append(event('three'));
  await sink.close();
  assert.deepEqual(collected.map((record) => record.event.tool), ['one', 'two', 'three']);
});

test('metrics record requests, denials, approvals and latency, and render in Prometheus format', () => {
  const metrics = createMetrics();
  recordEvent(metrics, { type: 'request', ts: '', method: 'POST', path: '/mcp', status: 200, durationMs: 12 });
  recordEvent(metrics, { type: 'request', ts: '', method: 'POST', path: '/mcp', status: 429, durationMs: 3 });
  recordEvent(metrics, { type: 'tool_call', ts: '', tool: 'create_quote', ok: false });
  recordEvent(metrics, { type: 'tool_call', ts: '', tool: 'create_quote', ok: true });
  recordEvent(metrics, { type: 'approval', ts: '', tool: 'create_quote', approvalId: 'ap-1', ok: true });
  recordEvent(metrics, { type: 'approval', ts: '', tool: 'create_quote', approvalId: 'ap-2', ok: false });

  assert.equal(counterValue(metrics, 'agentgate_requests_total', { status: '200' }), 1);
  assert.equal(counterValue(metrics, 'agentgate_requests_total', { status: '429' }), 1);
  assert.equal(counterValue(metrics, 'agentgate_tool_call_denials_total', { tool: 'create_quote' }), 1);
  assert.equal(counterValue(metrics, 'agentgate_approval_events_total', { outcome: 'granted' }), 1);
  assert.equal(counterValue(metrics, 'agentgate_approval_events_total', { outcome: 'not_granted' }), 1);
  const latency = histogramStats(metrics, 'agentgate_request_duration_ms');
  assert.equal(latency.count, 2);
  assert.equal(latency.sum, 15);

  const text = renderMetrics(metrics);
  assert.match(text, /# TYPE agentgate_requests_total counter/);
  assert.match(text, /agentgate_requests_total\{status="200"\} 1/);
  // Both observations (3 ms and 12 ms) fall in the le="20" bucket.
  assert.match(text, /agentgate_request_duration_ms_bucket\{le="20"\} 2/);
  assert.match(text, /agentgate_request_duration_ms_bucket\{le="\+Inf"\} 2/);
});

test('gateway overhead over the upstream catalog service stays within budget', async () => {
  const env = await setup();
  try {
    const gw = env.start();
    const samples = 40;

    const backend: number[] = [];
    for (let index = 0; index < samples; index += 1) {
      const started = performance.now();
      await fetch(`${env.catalog.url}/search?q=kettle`);
      backend.push(performance.now() - started);
    }

    const through: number[] = [];
    for (let index = 0; index < samples; index += 1) {
      const started = performance.now();
      const result = await call(gw.gateway, 'acme-assistant-key', 'catalog_search', { query: 'kettle' });
      through.push(performance.now() - started);
      assert.equal(result.status, 200);
      assert.match(result.text, /kettle-01/);
    }

    const percentile = (values: number[], p: number) => {
      const sorted = [...values].sort((left, right) => left - right);
      return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
    };
    const backendP95 = percentile(backend, 95);
    const gatewayP95 = percentile(through, 95);
    // The gateway does auth, scope checks, MCP framing and auditing around the
    // same upstream call. Budget: 6x the backend p95 plus 50 ms of fixed cost.
    assert.ok(
      gatewayP95 <= backendP95 * 6 + 50,
      `gateway p95 ${gatewayP95.toFixed(1)}ms exceeds budget against backend p95 ${backendP95.toFixed(1)}ms`,
    );
    await gw.audit.flush();
  } finally {
    await env.close();
  }
});
