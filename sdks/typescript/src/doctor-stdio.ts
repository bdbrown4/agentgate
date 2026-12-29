import type { DoctorCheck, DoctorSummary } from './doctor.ts';
import { isRecord } from './doctor-tools.ts';
import { type DoctorCase, matchDoctorCase, readDoctorCases } from './doctor-cases.ts';
import { validateJsonSchema } from './validate.ts';
import { checkStdioTools, stdioToolName } from './doctor-stdio-tools.ts';
import { StdioFailure, StdioTransport } from './doctor-stdio-transport.ts';
import { MCP_MODERN_VERSION } from './mcp-versions.ts';
import { handshakeProblem, legacyOffered, listingProblem, MCP_LEGACY_VERSION } from './doctor-protocol.ts';
import { VERSION } from './version.ts';
import { newQuality, scoreSearchResult, formatQuality } from './search-quality.ts';

const usage = `agentgate doctor --stdio [--json] [--timeout <ms>] [--legacy] [--env NAME] [--expect-tools a,b]
  [--cases <file.json> --allow-tools a,b] -- <command> [args...]
Starts one trusted local executable with your permissions. Startup can have side effects.
Default checks inspect metadata only. Supplying BOTH --cases and --allow-tools runs real tools.
Review every case first. List the exact tool names in the file. Calls can have lasting effects.
Use --legacy for servers that require initialize first. Repeat --env NAME to pass selected environment variables.`;

function parse(args: string[]) {
  const split = args.indexOf('--');
  const command = args[split + 1];
  if (split < 0 || !command?.trim() || command.startsWith('-') || command.includes('\0')) return;
  const flags = args.slice(0, split);
  const names: string[] = [];
  let expected: string[] = [];
  let caseFile: string | undefined;
  let allowed: string[] | undefined;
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
    else if (flag === '--cases') caseFile = value;
    else if (flag === '--expect-tools' || flag === '--allow-tools') {
      const tools = value.split(',').map(name => name.trim());
      if (tools.some(name => !stdioToolName.test(name))) return;
      if (flag === '--expect-tools') expected = tools;
      else {
        if (tools.length > 20 || new Set(tools).size !== tools.length) return;
        allowed = tools;
      }
    } else return;
  }
  if (!!caseFile !== !!allowed) return;
  return { command, args: args.slice(split + 2), names, timeout, expected, caseFile, allowed,
    legacy: seen.has('--legacy'), json: seen.has('--json') };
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
  const modern = !!probe && 'result' in probe && !legacyOffered(probe.result.supportedVersions);
  if (modern) {
    result = probe.result;
  } else {
    if (probe && 'code' in probe && probe.code === -32022 && !legacyOffered(probe.supported)) {
      throw new StdioFailure('No compatible version in the server’s protocol rejection.');
    }
    const init = await channel.request('initialize', { protocolVersion: MCP_LEGACY_VERSION, capabilities: {}, clientInfo });
    if (!init || 'code' in init) throw new StdioFailure('The server rejected initialize.');
    result = init.result;
  }
  const problem = handshakeProblem(result, modern);
  if (problem) throw new StdioFailure(problem);
  const protocolVersion = modern ? MCP_MODERN_VERSION : result.protocolVersion as string;
  if (!modern) channel.initialized();
  return {
    handshake: { method: modern ? 'server/discover' : 'initialize', protocolVersion },
    tools: isRecord(result.capabilities) && result.capabilities.tools !== undefined, modern, instructions: result.instructions,
  };
}

async function list(channel: StdioTransport, modern: boolean) {
  const tools: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const reply = await channel.request('tools/list', { ...(modern ? modernParams : {}), cursor });
    if (!reply || 'code' in reply) throw new StdioFailure('The server rejected tools/list.');
    const problem = listingProblem(reply.result, modern, tools.length);
    if (problem) throw new StdioFailure(problem);
    const { tools: entries, nextCursor } = reply.result;
    tools.push(...entries as unknown[]);
    if (nextCursor === undefined) return tools;
    if (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 4096 || cursors.has(nextCursor)) {
      throw new StdioFailure('Invalid or repeated tools/list cursor.');
    }
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new StdioFailure('Listing exceeded 20 pages.');
}

// A later invalid case must not permit an earlier tool to run. Only local cases
// specify the name and arguments. The peer cannot add cases or authorize calls.
function preflight(cases: DoctorCase[], tools: unknown[]) {
  const listed = new Map(tools.filter(isRecord).map(tool => [tool.name, tool]));
  for (const [i, test] of cases.entries()) {
    const tool = listed.get(test.tool);
    const schema = tool?.inputSchema;
    if (!isRecord(schema)) return 'Case ' + (i + 1) + ' requires a tool that was not listed.';
    const hints = tool?.annotations;
    if (test.expect.search && (!isRecord(hints) || hints.readOnlyHint !== true || hints.destructiveHint === true)) {
      return 'Search cases require an explicitly read-only tool without a destructive hint.';
    }
    if (validateJsonSchema(schema, test.arguments) !== null) {
      return 'Case ' + (i + 1) + ' arguments could not be validated against the input schema.';
    }
  }
}

async function inspect(options: NonNullable<ReturnType<typeof parse>>, cases: DoctorCase[]) {
  const start = performance.now();
  const checks: DoctorCheck[] = [];
  let channel: StdioTransport | undefined;
  let handshake: Awaited<ReturnType<typeof negotiate>>['handshake'] | undefined;
  let listed: string[] = [];
  let incomplete = false;
  const outcomes: DoctorCheck[] = cases.map((_, i) => ({
    id: 'mcp.case.' + (i + 1), title: 'Functional case ' + (i + 1),
    status: 'skip', observed: 'Not run because a previous check failed.',
  }));
  let current: DoctorCheck | undefined;
  const searchQuality = cases[0]?.expect.search ? newQuality(cases.length) : undefined;
  try {
    channel = new StdioTransport(options.command, options.args, options.names, options.timeout);
    const server = await negotiate(channel, options.legacy);
    handshake = server.handshake;
    checks.push({ id: 'mcp.handshake', title: 'MCP handshake', status: 'pass',
      observed: handshake.method + ' (' + handshake.protocolVersion + ')' });
    const tools = server.tools ? await list(channel, server.modern) : undefined;
    if (tools) {
      const result = checkStdioTools(tools, options.expected, server.instructions, server.modern);
      checks.push(...result.checks);
      listed = result.listed;
    } else {
      checks.push({ id: 'mcp.tools-list', title: 'MCP tools/list', status: 'skip', observed: 'Server did not advertise tools.' });
      if (options.expected.length || cases.length) checks.push({ id: 'mcp.expected-tools', title: 'Expected tools are listed',
        status: 'fail', observed: 'No tools capability was declared.' });
    }

    if (cases.length && tools && !checks.some(check => check.status === 'fail')) {
      const issue = preflight(cases, tools);
      if (issue) {
        checks.push({ id: 'mcp.preflight', title: 'Functional case validation', status: 'fail', observed: issue });
      } else {
        for (const [i, test] of cases.entries()) {
          current = outcomes[i];
          const reply = await channel.request('tools/call', {
            ...(server.modern ? modernParams : {}), name: test.tool, arguments: test.arguments,
          });
          const verdict = reply && 'result' in reply
            ? matchDoctorCase(test, reply.result, server.modern) : 'RPC error';
          if (verdict === 'pass' && searchQuality && test.expect.search && reply && 'result' in reply) {
            const issues = scoreSearchResult(searchQuality, test.expect.search, reply.result.structuredContent);
            if (!issues) {
              current.status = 'fail';
              current.observed = 'Invalid search results.';
              break;
            }
            current.status = issues.length ? 'fail' : 'pass';
            current.observed = issues.join(', ') || 'Search matched';
            continue;
          }
          current.status = verdict === 'pass' ? 'pass' : 'fail';
          current.observed = test.tool + ' · ' + (verdict === 'pass' ? 'expectations matched' : verdict);
          if (current.status === 'fail') break;
        }
      }
    }
  } catch (error) {
    // Never forward process errors, arguments, stderr, RPC text or payloads.
    incomplete = !(error instanceof StdioFailure) || error.incomplete;
    const observed = error instanceof StdioFailure ? error.message : 'Could not run the local check.';
    if (current) {
      current.status = 'fail';
      current.observed = observed;
    } else {
      checks.push({ id: handshake ? 'mcp.tools-list' : 'mcp.handshake', title: handshake ? 'MCP tools/list' : 'MCP handshake',
        status: 'fail', observed });
    }
  } finally {
    await channel?.close();
  }
  checks.push(...outcomes);
  const summary: DoctorSummary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) summary[check.status]++;
  return {
    schemaVersion: 1, tool: 'agentgate-doctor', transport: 'stdio', agentgate: VERSION,
    ...(searchQuality && { assessments: { searchQuality } }),
    ok: !incomplete && !summary.fail, incomplete, handshake, checks, summary,
    tools: { count: listed.length, listed }, toolCalls: channel?.toolCalls ?? 0, durationMs: Math.round(performance.now() - start),
  };
}

function format(report: Awaited<ReturnType<typeof inspect>>) {
  const lines = ['agentgate doctor · local MCP over stdio'];
  if (report.assessments) lines.push(formatQuality(report.assessments.searchQuality));
  for (const check of report.checks) {
    lines.push(check.status.padEnd(5) + check.id + '  ' + check.observed);
    if (check.remediation) lines.push('      ' + check.remediation);
  }
  const { count, listed } = report.tools;
  if (count) lines.push('Tools  ' + listed.slice(0, 20).join(', ') + (count > 20 ? ' … (see --json)' : ''));
  const status = report.incomplete ? 'INCOMPLETE' : report.ok ? 'PASS' : 'FAIL';
  lines.push(status + ' · ' + report.summary.warn + ' warning(s) · ' + report.toolCalls +
    ' business tool call' + (report.toolCalls === 1 ? '' : 's') + ' · ' + report.durationMs + ' ms');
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
  let cases: DoctorCase[] = [];
  if (options.caseFile && options.allowed) {
    try {
      cases = await readDoctorCases(options.caseFile);
    } catch {
      process.stderr.write('Invalid Doctor case file. Use a local JSON file up to 64 KiB with 1–20 cases.\n');
      return 2;
    }
    const selected = new Set(cases.map(test => test.tool));
    if (selected.size !== options.allowed.length || !options.allowed.every(name => selected.has(name))) {
      process.stderr.write('--allow-tools must list exactly the tools in the reviewed case file.\n');
      return 2;
    }
  }
  const report = await inspect(options, cases);
  process.stdout.write((options.json ? JSON.stringify(report, null, 2) : format(report)) + '\n');
  return report.incomplete ? 2 : report.ok ? 0 : 1;
}
