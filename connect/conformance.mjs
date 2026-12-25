// Black-box contract shared by all languages. Starts only checked-in examples on loopback.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { probeSite } from '@bdbrown4/agentgate';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const json = async file => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
const contract = await json('contract.json');
const source = await json('examples/bakery.json');
const config = await json('examples/agentgate.json');
// The cross-language suite shares one loopback address across its probes.
// Leave the shipped example's rate limit unchanged.
config.rateLimit = { max: 500, windowMs: 60000 };
const exe = process.platform === 'win32' ? '.exe' : '';
const node = process.execPath;
const installedGateway = process.argv.includes('--installed');
const ts = [node, resolve(root, installedGateway
  ? join(process.env.AGENTGATE_TEST_INSTALL ?? 'connect/artifacts/installed', 'node_modules/@bdbrown4/agentgate/bin/agentgate.js')
  : 'sdks/typescript/bin/agentgate.js'), 'connect'];
const target = process.env.CARGO_TARGET_DIR || resolve(root, 'sdks/rust/target');
const entries = new Map([
  ['typescript', [node, '--experimental-strip-types', 'connect/examples/bakery.ts']],
  ['python', ['python', 'sdks/python/examples/bakery.py']],
  ['dotnet', ['dotnet', 'sdks/dotnet/Bakery/bin/Release/net10.0/Bakery.dll']],
  ['go', [resolve(root, 'connect/artifacts/bakery-go' + exe)]],
  ['rust', [join(target, 'debug/examples/bakery' + exe)]],
]);
const doctors = new Map([
  ['python', ['python', '-m', 'agentgate_connect']],
  ['go', [resolve(root, 'connect/artifacts/agentgate-doctor-go' + exe)]],
  ['dotnet', ['dotnet', 'sdks/dotnet/DoctorCli/bin/Release/net10.0/DoctorCli.dll']],
  ['rust', [join(target, 'debug/agentgate-doctor-rs' + exe)]],
]);
const checkNative = process.argv.includes('--doctors');
const gateway = process.argv.find(v => v.startsWith('--gateway='))?.split('=')[1] ?? 'typescript';
assert.ok(entries.has(gateway) || gateway === 'all', 'Choose --gateway=typescript, python, dotnet, go, rust or all');
const gateways = gateway === 'all' ? [...entries.keys()] : [gateway];
const requested = process.argv.slice(2).filter(name => !['--doctors', '--installed'].includes(name) && !name.startsWith('--gateway='));
const languages = requested.length ? requested : [...entries.keys()];
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AGENTGATE_/i.test(key)));
const secret = () => randomBytes(32).toString('hex');
const exec = async ([file, ...args], extra, vars = env) =>
  (await run(file, [...args, ...extra], { cwd: root, env: vars, windowsHide: true, timeout: 25000 })).stdout;

async function port() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(done => server.close(done));
  return port;
}

function start([file, ...args], vars, children) {
  const child = spawn(file, args, { cwd: root, env: vars, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let log = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', b => { log = (log + b).slice(-1500); });
  }
  child.on('error', error => { log = error.message; });
  return async (url, status, init = {}) => {
    const deadline = Date.now() + 25000;
    while (child.exitCode === null && !child.signalCode && child.pid && Date.now() < deadline) {
      const reply = await fetch(url, { ...init, signal: AbortSignal.timeout(1500) }).catch(() => null);
      if (reply) {
        await reply.body?.cancel();
        assert.equal(reply.status, status, 'Unexpected HTTP status on ' + url + ' (' + reply.status + ')');
        return;
      }
      await delay(75);
    }
    throw new Error('No listener for ' + url + '. ' + log.replace(/[a-f0-9]{64}/gi, '[redacted]'));
  };
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode || !child.pid) return;
  const closed = once(child, 'exit').catch(() => {});
  child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
  await closed;
  clearTimeout(timer);
}

const accept = 'application/json, text/event-stream';
const revision = '2026-07-28';
async function checkDoctors(base, reader) {
  for (const [name, program] of doctors) {
    const installed = process.env['AGENTGATE_DOCTOR_' + name.toUpperCase()];
    for (const scoped of [false, true]) {
      const names = scoped ? [contract.public, contract.scoped] : [contract.public];
      const args = [base, '--json', '--front-door', '--domain-root', '--disable', 'a2a,ucp',
        '--expect-tools', names.join(',')];
      if (scoped) args.push('--bearer-env', 'CONNECT_CHECKER');
      let raw;
      try {
        raw = await exec(installed ? [installed] : program, args, scoped ? { ...env, CONNECT_CHECKER: reader } : env);
      } catch (e) {
        const report = e.stdout?.startsWith('{') ? JSON.parse(e.stdout) : undefined;
        const ids = report?.checks?.filter(c => c.status === 'fail').map(c => c.id) || [e.code];
        throw new Error(name + ' Doctor ' + (scoped ? 'scoped' : 'public') + ' failed on ' + ids.join(', '));
      }
      assert.ok(!raw.includes(reader), name + ' Doctor leaked a credential');
      const report = JSON.parse(raw);
      assert.equal(report.engine, name);
      assert.equal(report.ok, true);
      assert.equal(report.toolCalls, 0);
      assert.deepEqual(report.tools.listed.sort(), names.sort());
      for (const id of ['mcp.handshake', 'mcp.tools-list', 'mcp.tool-card-matches', 'domain-root.mcp',
        'front-door.links', 'front-door.markdown', 'mcp.expected-tools']) {
        assert.equal(report.checks.find(c => c.id === id)?.status, 'pass', name + ' ' + id);
      }
      for (const key of ['connection', 'machineReadable', 'textOnly']) {
        assert.equal(report.assessments[key].status, 'pass', name + ' ' + key);
      }
    }
  }
}
async function exercise(base, reader, service) {
  let id = 0;
  async function rpc(method, params = {}, key, modern = false) {
    const headers = { accept, 'content-type': 'application/json' };
    if (key) headers.authorization = 'Bearer ' + key;
    if (modern) {
      headers['mcp-method'] = method;
      headers['mcp-protocol-version'] = revision;
      if (method === 'tools/call') headers['mcp-name'] = params.name;
      params = { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': revision,
        'io.modelcontextprotocol/clientCapabilities': {} } };
    }
    const body = { jsonrpc: '2.0', method, params, id: ++id };
    const response = await fetch(base + '/mcp', { method: 'POST', headers, body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000) });
    assert.equal(response.status, 200, method + ' HTTP ' + response.status);
    const data = await response.json();
    assert.equal(data.id, body.id);
    assert.equal(data.jsonrpc, '2.0');
    return data;
  }
  const call = (name, args, key, modern) => rpc('tools/call', { name, arguments: args }, key, modern);
  const guide = await fetch(base + '/', { headers: { accept: 'text/markdown' } });
  assert.match(guide.headers.get('content-type'), /^text\/markdown/);
  assert.match(guide.headers.get('link'), /rel="mcp"/);
  assert.ok((await guide.text()).includes(base + '/mcp'));
  for (const path of ['/', '/llms.txt', '/agents', '/agents.md', '/.well-known/mcp-server-card.json',
    '/.well-known/ai-catalog.json', '/mcp/server-card', '/webmcp.js']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    const text = await res.text();
    if (path === '/') assert.match(text, /<script defer src="\/webmcp\.js"><\/script>/);
    for (const value of [contract.scoped, 'inventory:read', reader, service, source.tokenEnv]) {
      assert.ok(!text.includes(value), path + ' leaked private configuration');
    }
    if (path === '/.well-known/mcp-server-card.json') {
      assert.deepEqual(JSON.parse(text).tools.map(t => t.name), [contract.public]);
    }
  }
  const doctor = await probeSite(base, { frontDoor: true, domainRoot: true, disabledSurfaces: ['a2a', 'ucp'],
    expectedTools: [contract.public] });
  if (process.env.CONNECT_VERBOSE) console.log(doctor.checks.filter(c => c.status === 'warn').map(c => [c.id, c.observed]));
  assert.equal(doctor.ok, true, JSON.stringify(doctor.checks.filter(c => c.status === 'fail')));
  assert.equal(doctor.summary.warn, 0, 'Review discovery warnings with CONNECT_VERBOSE=1');
  assert.equal(doctor.toolCalls, 0);
  assert.deepEqual(doctor.tools.listed, [contract.public]);
  for (const name of ['mcp.handshake', 'mcp.tools-list', 'mcp.tool-card-matches']) {
    assert.equal(doctor.checks.find(check => check.id === name)?.status, 'pass', name);
  }
  const legacy = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'connect-conformance', version: '1' } });
  assert.equal(legacy.result.protocolVersion, '2025-11-25');
  assert.ok((await rpc('server/discover', {}, undefined, true)).result.supportedVersions.includes(revision));
  for (const modern of [false, true]) {
    const publicList = (await rpc('tools/list', {}, undefined, modern)).result.tools;
    assert.deepEqual(publicList.map(t => t.name), [contract.public]);
    assert.equal(publicList[0].annotations.readOnlyHint, true);
    const basket = publicList[0].inputSchema;
    assert.deepEqual([...basket.required].sort(), ['quantity', 'sliced']);
    assert.equal(basket.additionalProperties, false);
    assert.equal(basket.properties.quantity.minimum, 1);
    assert.equal(basket.properties.quantity.maximum, 12);
    assert.equal(basket.properties.quantity.type, 'integer');
    assert.equal(basket.properties.sliced.type, 'boolean');
    const scopedList = (await rpc('tools/list', {}, reader, modern)).result.tools;
    assert.deepEqual(scopedList.map(t => t.name).sort(), [contract.public, contract.scoped].sort());
    const denied = await call(contract.scoped, {}, undefined, modern);
    assert.equal(denied.error?.code, -32602);
    assert.match(denied.error.message, /^Unknown tool/);
    const stock = await call(contract.scoped, {}, reader, modern);
    assert.deepEqual(stock.result?.structuredContent, contract.stock, JSON.stringify(stock));
    for (const sample of contract.quotes) {
      const quote = await call(contract.public, sample.arguments, undefined, modern);
      assert.deepEqual(quote.result?.structuredContent, sample.expected, JSON.stringify(quote));
    }
    for (const args of contract.invalid) {
      const reply = await call(contract.public, args, undefined, modern);
      assert.ok(reply.error?.code === -32602 || reply.result?.isError === true, 'Invalid basket accepted: ' + JSON.stringify(args));
      assert.equal(reply.result?.structuredContent, undefined);
    }
  }
  const refused = await fetch(base + '/mcp', { method: 'POST', headers: { accept, 'content-type': 'application/json',
    authorization: 'Bearer ' + service }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(refused.status, 401);
  await refused.body?.cancel();

  // Run only our own generated script against a minimal WebMCP provider.
  const tools = [];
  const dom = { modelContext: { registerTool: tool => { tools.push(tool); } } };
  const script = await (await fetch(base + '/webmcp.js')).text();
  new Function('document', 'fetch', script)(dom, (path, init) => {
    assert.equal(path, '/mcp');
    assert.equal(init.credentials, 'omit');
    return fetch(base + path, init);
  });
  assert.deepEqual(tools.map(t => t.name), [contract.public]);
  const sample = contract.quotes[0];
  const viaBrowser = await tools[0].execute(sample.arguments);
  assert.deepEqual(viaBrowser.structuredContent, sample.expected);
  return doctor.summary;
}

async function verify(language, host) {
  const installed = process.env['AGENTGATE_DOCTOR_' + host.toUpperCase()];
  const cli = host === 'typescript' ? ts : [...(installed ? [installed] : doctors.get(host)), 'connect'];
  const program = entries.get(language);
  assert.ok(program, 'Choose typescript, python, dotnet, go or rust');
  const children = [];
  const folder = await mkdtemp(join(tmpdir(), 'agentgate-connect-'));
  const path = join(folder, 'agentgate.json');
  try {
    const service = secret(), reader = secret();
    const serviceEnv = { ...env, AGENTGATE_BAKERY_TOKEN: service };
    const gatewayEnv = { ...serviceEnv, AGENTGATE_READER_KEY: reader };
    const internalPort = String(await port());
    const url = 'http://127.0.0.1:' + internalPort + '/mcp';
    const emitted = JSON.parse(await exec(program, ['--source', internalPort]));
    assert.deepEqual(emitted, { ...source, url });
    const listening = start([...program, internalPort], serviceEnv, children);
    // Stateless transports may not map a GET route. Exercise the actual MCP operation.
    await listening(url, 401, { method: 'POST', headers: { accept, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    for (const [token, origin, status] of [[reader, false, 401], [service, true, 403]]) {
      const res = await fetch(url, { method: 'POST', headers: {
        authorization: 'Bearer ' + token, ...(origin && { origin: 'null' }), accept,
      } });
      assert.equal(res.status, status, 'Private listener boundary');
      await res.body?.cancel();
    }
    const base = 'http://127.0.0.1:' + await port();
    await writeFile(join(folder, 'bakery.json'), JSON.stringify(emitted));
    await writeFile(path, JSON.stringify({ ...config, site: { ...config.site, url: base } }));
    assert.match(await exec(cli, [path, '--validate']), /valid/);
    assert.match(await exec(cli, [path, '--check'], gatewayEnv), /discovery passed/);
    const serving = start([...cli, path], gatewayEnv, children);
    await serving(base + '/health', 200);
    const summary = await exercise(base, reader, service);
    if (checkNative) {
      await checkDoctors(base, reader);
      console.log('PASS', language, 'through', host, '× 4 native Doctors × 2 access policies');
    }
    console.log('PASS', language, 'through', host, 'public $20 quote, scoped inventory, MCP × 2, WebMCP, Doctor', summary);
  } finally {
    await Promise.all(children.map(stop));
    await rm(folder, { recursive: true, force: true });
  }
}

for (const host of gateways) {
  for (const language of languages) {
    try { await verify(language, host); }
    catch (error) { console.error('FAIL', language, 'through', host, error); process.exitCode = 1; }
  }
}
