import { isRecord, objectValue, type JsonObject } from './json-object.ts';
import { MCP_LEGACY_VERSION, MCP_MODERN_VERSION } from './mcp-versions.ts';
import type { ResolvedOptions } from './types.ts';
import { VERSION } from './version.ts';

interface Reply {
  status: number;
  result?: JsonObject;
  error?: JsonObject;
}

// This client only talks to the temporary server started by the CLI. Its
// responses are JSON or a single SSE message, with no progress token.
async function rpc(url: string, body: JsonObject, headers: Record<string, string> = {}): Promise<Reply> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const payload =
    text.startsWith('event:') || text.startsWith('data:')
      ? (text
          .split('\n')
          .find((line) => line.startsWith('data: '))
          ?.slice(6) ?? '{}')
      : text;
  const status = response.status;
  if (status !== 200) return { status, error: { message: 'HTTP ' + status } };
  let data: JsonObject | undefined;
  try {
    data = objectValue(JSON.parse(payload));
  } catch {
    return { status, error: { message: 'Invalid JSON response' } };
  }
  if (data?.jsonrpc !== '2.0' || data.id !== body.id || 'method' in data) {
    return { status, error: { message: 'Invalid JSON-RPC reply' } };
  }
  if ('error' in data) {
    return { status, error: objectValue(data.error) ?? { message: 'Invalid JSON-RPC error' } };
  }
  if (!isRecord(data.result)) return { status, error: { message: 'Missing JSON-RPC result' } };
  return { status, result: data.result };
}

function sampleArguments(schema: unknown) {
  const input = objectValue(schema);
  const properties = objectValue(input?.properties);
  const args: JsonObject = Object.create(null);
  if (!Array.isArray(input?.required)) return args;
  for (const key of input.required) {
    if (typeof key !== 'string') continue;
    const property = objectValue(properties?.[key]);
    if (property && 'const' in property) args[key] = property.const;
    else if (Array.isArray(property?.enum) && property.enum.length) args[key] = property.enum[0];
    else if (property?.type === 'number' || property?.type === 'integer') args[key] = 1;
    else args[key] = property?.type === 'boolean' ? true : 'example';
  }
  return args;
}

type Step = { status: 'ok' | 'warn' | 'FAIL'; detail: string };

function toolStep({ status, result, error }: Reply): Step {
  const content = result?.content;
  const first = Array.isArray(content) ? objectValue(content[0])?.text : undefined;
  const detail = first ?? error?.message;
  const text = typeof detail === 'string' ? detail.slice(0, 90).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ') : '';
  if (status !== 200 || error || !result || !Array.isArray(content)) {
    return { status: 'FAIL', detail: text || 'Invalid MCP response' };
  }

  // An output schema moves the notice into errorData. Never print the
  // private approval link or try to approve the call.
  const errorData = objectValue(result._meta)?.['io.github.bdbrown4.agentgate/errorData'];
  const approval = objectValue(result.structuredContent)?.approval ?? objectValue(errorData)?.approval;
  if (objectValue(approval)?.status === 'pending') {
    return { status: 'ok', detail: 'approval pending (expected, tool not executed)' };
  }
  if (!result.isError) return { status: 'ok', detail: text };
  if (
    /^(?:Tool failed|Hook failed|Tool timed out after |Tool policy changed |Tool result (?:withheld|did not match)|Approval service unavailable)/.test(
      text,
    )
  ) {
    return { status: 'FAIL', detail: text };
  }
  if (/scope|Forbidden|unauthorized/i.test(text)) {
    return { status: 'ok', detail: 'refused anonymously (expected): ' + text };
  }
  // A sample ID may legitimately be absent from the application's database.
  return { status: 'warn', detail: 'tool rejected sample input' + (text ? ': ' + text : '') };
}

type RecordStep = (ok: boolean | 'warn', label: string, detail?: unknown) => void;

async function simulateMcp(base: string, step: RecordStep) {
  const endpoint = base + '/mcp';
  const init = await rpc(endpoint, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: MCP_LEGACY_VERSION,
      capabilities: {},
      clientInfo: { name: 'agentgate simulate', version: VERSION },
    },
  });
  step(
    typeof objectValue(init.result?.serverInfo)?.name === 'string' &&
      typeof init.result?.protocolVersion === 'string',
    'MCP initialize',
    objectValue(init.result?.serverInfo)?.name ?? init.error?.message,
  );

  const list = await rpc(endpoint, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const tools = Array.isArray(list.result?.tools) ? list.result.tools.filter(isRecord) : [];
  const names = tools.map((tool) => tool.name).join(', ') || 'none';
  step(tools.length > 0, 'MCP tools/list', tools.length + ' tool(s): ' + names);
  for (const tool of tools) {
    const args = sampleArguments(tool.inputSchema);
    const call = await rpc(endpoint, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: tool.name, arguments: args },
    });
    const label =
      'MCP tools/call ' + tool.name + (Object.keys(args).length ? ' ' + JSON.stringify(args) : '');
    const { status, detail } = toolStep(call);
    step(status === 'warn' ? 'warn' : status === 'ok', label, detail);
  }

  const modern = await rpc(
    endpoint,
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'server/discover',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MCP_MODERN_VERSION,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    },
    { 'mcp-protocol-version': MCP_MODERN_VERSION, 'mcp-method': 'server/discover' },
  );
  const versions = modern.result?.supportedVersions;
  step(
    Array.isArray(versions) && versions.includes(MCP_MODERN_VERSION),
    'MCP ' + MCP_MODERN_VERSION + ' server/discover',
    (Array.isArray(versions) && versions.join(', ')) || modern.error?.message,
  );
}

async function simulateA2a(base: string, step: RecordStep) {
  const response = await fetch(base + '/.well-known/agent-card.json');
  const card = objectValue(await response.json().catch(() => undefined));
  const first = Array.isArray(card?.supportedInterfaces)
    ? objectValue(card.supportedInterfaces[0])
    : undefined;
  const version = card?.protocolVersion ?? first?.protocolVersion;
  step(
    response.status === 200 && typeof card?.name === 'string' && typeof version === 'string',
    'A2A agent card',
    card?.name ? card.name + ' (' + version + ')' : 'HTTP ' + response.status,
  );

  const message = {
    kind: 'message',
    messageId: crypto.randomUUID(),
    role: 'user',
    parts: [{ kind: 'text', text: 'Hello from agentgate simulate' }],
  };
  const a2a = await rpc(base + '/a2a', {
    jsonrpc: '2.0',
    id: 4,
    method: 'message/send',
    params: { message },
  });
  step(
    a2a.result?.kind === 'message' || a2a.result?.kind === 'task',
    'A2A message/send',
    String(a2a.error?.message ?? a2a.result?.kind ?? 'Invalid A2A result').slice(0, 90),
  );
}

export async function runSimulation(
  base: string,
  output: NodeJS.WritableStream,
  surfaces: ResolvedOptions['surfaces'],
): Promise<number> {
  const write = (line: string) => output.write(line + '\n');
  let failures = 0;
  const step: RecordStep = (ok, label, detail) => {
    const mark = ok === 'warn' ? 'warn ' : ok ? 'ok   ' : 'FAIL ';
    write(mark + label + (detail ? ' - ' + detail : ''));
    if (!ok) failures++;
  };

  write('simulating ' + base);
  if (surfaces.mcp) await simulateMcp(base, step);
  else write('skip MCP (disabled)');
  if (surfaces.a2a) await simulateA2a(base, step);
  else write('skip A2A (disabled)');
  if (!surfaces.mcp && !surfaces.a2a) {
    write('No enabled MCP or A2A routes to simulate.');
    return 1;
  }

  write(
    failures
      ? '\n' + failures + ' step(s) failed. Fix the config, then run "agentgate simulate" again.'
      : '\nEverything answered. Next: mount the gateway in your app (agentgate --help).',
  );
  return failures ? 1 : 0;
}
