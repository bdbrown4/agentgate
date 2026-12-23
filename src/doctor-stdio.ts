import type { DoctorCheck, DoctorSummary } from './doctor.ts';
import { isRecord } from './doctor-tools.ts';
import { checkStdioTools } from './doctor-stdio-tools.ts';
import { StdioFailure, StdioTransport } from './doctor-stdio-transport.ts';
import { MCP_MODERN_VERSION, MCP_PROTOCOL_VERSIONS, isModernMcpVersion } from './surfaces/mcp.ts';
import { VERSION } from './version.ts';

const usage = `agentgate doctor --stdio [--json] [--timeout <ms>] [--legacy] [--env NAME] [--expect-tools a,b] -- <command> [args...]
Starts one trusted local executable with your permissions. Startup can have side effects.
Doctor checks the handshake and tool metadata without invoking any tools.
Use --legacy for servers that require initialize first. Repeat --env NAME to pass selected environment variables.`;

function parse(args: string[]) {
  const split = args.indexOf('--');
  const command = args[split + 1];
  if (split < 0 || !command?.trim() || command.startsWith('-') || command.includes('\0')) return;
  const flags = args.slice(0, split);
  const names: string[] = [];
  let expected: string[] = [];
  let timeout = 5000;
  const seen = new Set<string>();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag !== '--env' && seen.has(flag)) return;
    seen.add(flag);
    if (flag === '--json' || flag === '--legacy') continue;
    const value = flags[++i];
    if (!value || value.startsWith('--')) return;
    if (flag === '--timeout' && /^[1-9]\d*$/.test(value) && +value <= 120_000) timeout = +value;
    else if (flag === '--env' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && Object.hasOwn(process.env, value)) names.push(value);
    else if (flag === '--expect-tools') {
      expected = value.split(',').map(name => name.trim());
      if (expected.some(name => !/^[A-Za-z0-9_.-][A-Za-z0-9_.:/-]{0,127}$/.test(name))) return;
    } else return;
  }
  return { command, args: args.slice(split + 2), names, timeout, expected, legacy: seen.has('--legacy'), json: seen.has('--json') };
}

const clientInfo = { name: 'agentgate-doctor', version: VERSION };
const modernParams = { _meta: {
  'io.modelcontextprotocol/protocolVersion': MCP_MODERN_VERSION,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': clientInfo,
} };

async function negotiate(channel: StdioTransport, legacy: boolean) {
  // Use the same process for both eras. Never start an executable a second
  // time just because its discovery probe failed.
  const probe = legacy ? undefined : await channel.request('server/discover', modernParams);
  let result: Record<string, unknown>;
  let protocolVersion: string;
  const modern = !!probe && 'result' in probe;
  if (modern) {
    result = probe.result;
    const versions = result.supportedVersions;
    if (result.resultType !== undefined && result.resultType !== 'complete') {
      throw new StdioFailure('Expected a complete server/discover response.');
    }
    if (!Array.isArray(versions) || !versions.includes(MCP_MODERN_VERSION) ||
        !versions.every(v => typeof v === 'string') ||
        (result.protocolVersion !== undefined && result.protocolVersion !== MCP_MODERN_VERSION)) {
      throw new StdioFailure('server/discover returned incompatible protocol versions.');
    }
    protocolVersion = MCP_MODERN_VERSION;
  } else {
    if (probe?.code === -32022) {
      const versions = probe.supported;
      if (!Array.isArray(versions) || !versions.length ||
          !versions.every(v => typeof v === 'string' && !isModernMcpVersion(v)) ||
          !versions.some(v => MCP_PROTOCOL_VERSIONS.includes(v))) {
        throw new StdioFailure('No compatible version in the server’s protocol rejection.');
      }
    }
    const init = await channel.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo });
    if (!init || 'code' in init) throw new StdioFailure('The server rejected initialize.');
    result = init.result;
    if (typeof result.protocolVersion !== 'string' || !MCP_PROTOCOL_VERSIONS.some(v => v === result.protocolVersion && !isModernMcpVersion(v))) {
      throw new StdioFailure('The server negotiated an unsupported legacy version.');
    }
    protocolVersion = result.protocolVersion;
  }
  const info = result.serverInfo ?? (isRecord(result._meta) ? result._meta['io.modelcontextprotocol/serverInfo'] : undefined);
  if ((!modern || info !== undefined) &&
      (!isRecord(info) || typeof info.name !== 'string' || !info.name.trim() || typeof info.version !== 'string')) {
    throw new StdioFailure('Invalid serverInfo. Supply a name and version.');
  }
  const capabilities = result.capabilities;
  if (!isRecord(capabilities) || (capabilities.tools !== undefined && !isRecord(capabilities.tools)) ||
      (result.instructions !== undefined && typeof result.instructions !== 'string')) {
    throw new StdioFailure('Invalid server capabilities or instructions.');
  }
  if (!modern) channel.initialized();
  return {
    handshake: { method: modern ? 'server/discover' : 'initialize', protocolVersion },
    tools: capabilities.tools !== undefined, modern, instructions: result.instructions,
  };
}

async function list(channel: StdioTransport, modern: boolean) {
  const tools: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const reply = await channel.request('tools/list', { ...(modern ? modernParams : {}), cursor });
    if (!reply || 'code' in reply) throw new StdioFailure('The server rejected tools/list.');
    const { tools: entries, nextCursor, resultType, cacheScope, ttlMs } = reply.result;
    if (!Array.isArray(entries) || (modern && resultType !== undefined && resultType !== 'complete')) {
      throw new StdioFailure('Expected a complete tools/list result with a tools array.');
    }
    if (modern && (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 0 ||
        (cacheScope !== 'public' && cacheScope !== 'private'))) {
      throw new StdioFailure('MCP 2026 tools/list requires a nonnegative integer ttlMs and public or private cacheScope.');
    }
    if (tools.length + entries.length > 4096) throw new StdioFailure('Listing exceeded 4096 tools.');
    tools.push(...entries);
    if (nextCursor === undefined) return tools;
    if (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 4096 || cursors.has(nextCursor)) {
      throw new StdioFailure('Invalid or repeated tools/list cursor.');
    }
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new StdioFailure('Listing exceeded 20 pages.');
}

async function inspect(options: NonNullable<ReturnType<typeof parse>>) {
  const start = performance.now();
  const checks: DoctorCheck[] = [];
  let channel: StdioTransport | undefined;
  let handshake: Awaited<ReturnType<typeof negotiate>>['handshake'] | undefined;
  let listed: string[] = [];
  let incomplete = false;
  try {
    channel = new StdioTransport(options.command, options.args, options.names, options.timeout);
    const server = await negotiate(channel, options.legacy);
    handshake = server.handshake;
    checks.push({ id: 'mcp.handshake', title: 'MCP handshake', status: 'pass',
      observed: handshake.method + ' (' + handshake.protocolVersion + ')' });
    if (server.tools) {
      const result = checkStdioTools(await list(channel, server.modern), options.expected, server.instructions, server.modern);
      checks.push(...result.checks);
      listed = result.listed;
    } else {
      checks.push({ id: 'mcp.tools-list', title: 'MCP tools/list', status: 'skip', observed: 'Server did not advertise tools.' });
      if (options.expected.length) checks.push({ id: 'mcp.expected-tools', title: 'Expected tools are listed',
        status: 'fail', observed: 'No tools capability was declared.' });
    }
  } catch (error) {
    // Never forward process errors, arguments, stderr, RPC text or payloads.
    incomplete = !(error instanceof StdioFailure) || error.incomplete;
    checks.push({ id: handshake ? 'mcp.tools-list' : 'mcp.handshake', title: handshake ? 'MCP tools/list' : 'MCP handshake',
      status: 'fail', observed: error instanceof StdioFailure ? error.message : 'Could not run the local check.' });
  } finally {
    await channel?.close();
  }
  const summary: DoctorSummary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) summary[check.status]++;
  return {
    schemaVersion: 1, tool: 'agentgate-doctor', transport: 'stdio', agentgate: VERSION,
    ok: !incomplete && !summary.fail, incomplete, handshake, checks, summary,
    tools: { count: listed.length, listed }, toolCalls: 0, durationMs: Math.round(performance.now() - start),
  };
}

function format(report: Awaited<ReturnType<typeof inspect>>) {
  const lines = ['agentgate doctor · local MCP over stdio'];
  for (const check of report.checks) {
    lines.push(check.status.padEnd(5) + check.id + '  ' + check.observed);
    if (check.remediation) lines.push('      ' + check.remediation);
  }
  const { count, listed } = report.tools;
  if (count) lines.push('Tools  ' + listed.slice(0, 20).join(', ') + (count > 20 ? ' … (see --json)' : ''));
  const status = report.incomplete ? 'INCOMPLETE' : report.ok ? 'PASS' : 'FAIL';
  lines.push(status + ' · ' + report.summary.warn + ' warning(s) · 0 business tool calls · ' + report.durationMs + ' ms');
  return lines.join('\n');
}

export async function runStdioDoctor(args: string[]) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    process.stdout.write(usage + '\n');
    return 0;
  }
  const options = parse(args);
  if (!options) {
    process.stderr.write(usage + '\nCheck flags before --, a timeout of 1–120000 ms and that each --env name is set.\n');
    return 2;
  }
  const report = await inspect(options);
  process.stdout.write((options.json ? JSON.stringify(report, null, 2) : format(report)) + '\n');
  return report.incomplete ? 2 : report.ok ? 0 : 1;
}
