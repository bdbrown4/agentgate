import { createServer } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { probeSite } from '../src/doctor.ts';

// Use a fresh gateway so this diagnostic run has its own demo rate window.
test('Node showcase publishes all six storefront signals and connects on the configured port', async t => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, 'localhost', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const { port } = server.address() as { port: number };
  const previous = process.env.PORT;
  process.env.PORT = String(port);
  try {
    const { handle } = await import('../../../demo/showcase/server.ts');
    server.on('request', handle);
  } finally {
    if (previous === undefined) delete process.env.PORT;
    else process.env.PORT = previous;
  }
  const report = await probeSite('http://localhost:' + port + '/', { storefront: true, frontDoor: true });
  const checks = report.checks.filter(c => c.id.startsWith('storefront.'));
  assert.equal(checks.length, 6);
  for (const c of checks) assert.equal(c.status, 'pass', JSON.stringify(c));
  assert.ok(report.ok, JSON.stringify(report.checks.filter(c => c.status === 'fail')));
  assert.equal(report.assessments.connection.outcome, 'ready');
  assert.equal(report.toolCalls, 0);
});
