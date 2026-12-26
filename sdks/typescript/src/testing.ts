/**
 * Test-only, application-owned contract for three independent entry points.
 * No network client, tool discovery, retries, browser or credentials are implicit.
 */
type Fields = Record<string, unknown>;
type MaybePromise<T> = T | Promise<T>;

export type ContractProtocol = 'mcp' | 'webmcp' | 'a2a';
export type ContractStage = 'setup' | 'before' | 'invoke' | 'response' | 'after' | 'state' | 'project' | 'expect';

/** POST this request to your isolated gateway. Parse the reply as JSON. */
export interface ContractRequest {
  path: '/mcp' | '/a2a';
  headers: Record<string, string>;
  body: Fields;
}

/** Return the HTTP status and decoded JSON-RPC envelope without unwrapping it. */
export interface ContractResponse {
  status: number;
  body: unknown;
}

/** Only a confirmed business tool error belongs in toolError. Throw on transport failures. */
export type ContractOutcome = { data: Fields; toolError?: never } | { toolError: string; data?: never };

export interface ReadOnlyContract {
  /** Public tool invoked once on MCP and once in the browser. A2A receives input as a data part. */
  tool: string;
  input: Fields;
  /** Nonempty application result to match exactly, independently of the first response. */
  expected: Fields;
  /** Fresh nonempty snapshot of the state the operation must preserve. */
  observe(): MaybePromise<Fields>;
  /** Dispatch only to an isolated application. Enforce a deadline in the adapter. */
  exchange(request: ContractRequest): MaybePromise<ContractResponse>;
  /** Invoke the registered page tool with a browser driver. Never substitute an HTTP call. */
  webMcp(name: string, input: Fields): MaybePromise<ContractOutcome>;
  /** Select a common business result or assert extra invariants. Defaults to the complete data object. */
  project?(outcome: ContractOutcome): MaybePromise<Fields>;
}

/** Fixed labels only. Caught exceptions, customer data and raw replies stay out of the failure. */
export class ContractFailure extends Error {
  readonly protocol: ContractProtocol | 'setup';
  readonly stage: ContractStage;
  constructor(protocol: ContractProtocol | 'setup', stage: ContractStage) {
    super('Read-only contract failed: ' + protocol + '/' + stage);
    this.name = 'ContractFailure';
    this.protocol = protocol;
    this.stage = stage;
  }
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid contract value');
}
function object(value: unknown): Fields {
  requireValid(value && typeof value === 'object' && !Array.isArray(value));
  return value as Fields;
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// Take a detached, strict JSON snapshot. Reject values JSON.stringify would
// silently omit/coerce (e.g. undefined, a sparse slot, NaN or a Date).
function copy(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    requireValid(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));
    return value;
  }
  if (Array.isArray(value)) {
    requireValid(Object.keys(value).length === value.length);
    return Array.from(value, copy);
  }
  const fields = object(value);
  const proto = Object.getPrototypeOf(fields);
  requireValid((proto === Object.prototype || proto === null) && Reflect.ownKeys(fields).length === Object.keys(fields).length);
  return Object.fromEntries(Object.keys(fields).sort().map(key => [key, copy(fields[key])]));
}
function snapshot(value: unknown): string {
  const record = object(copy(value));
  requireValid(Object.keys(record).length);
  return JSON.stringify(record);
}

function request(name: string, input: Fields, mcp: boolean, id: string): ContractRequest {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (mcp) headers.Accept += ', text/event-stream';
  else headers['A2A-Version'] = '1.0';
  const params = mcp ? { name, arguments: input } : {
    message: { messageId: crypto.randomUUID(), role: 'ROLE_USER', parts: [{ data: input }] },
    configuration: { acceptedOutputModes: ['application/json'] },
  };
  return { path: mcp ? '/mcp' : '/a2a', headers,
    body: { jsonrpc: '2.0', id, method: mcp ? 'tools/call' : 'SendMessage', params } };
}

function decode(response: ContractResponse, id: string, mcp: boolean): ContractOutcome {
  const body = object(response.body);
  requireValid(response.status === 200 && body.jsonrpc === '2.0' && body.id === id && !('error' in body));
  const result = object(body.result);
  if (mcp) {
    requireValid(Array.isArray(result.content));
    if (result.isError === true) {
      const first = object(result.content[0]);
      requireValid(first.type === 'text' && text(first.text) && !('structuredContent' in result));
      return { toolError: first.text };
    }
    requireValid(!('isError' in result) || result.isError === false);
    return { data: object(result.structuredContent) };
  }
  const message = object(result.message);
  requireValid(!('task' in result) && message.role === 'ROLE_AGENT' && text(message.messageId));
  requireValid(Array.isArray(message.parts) && message.parts.length === 1);
  const part = object(message.parts[0]);
  requireValid(!('text' in part) && !('raw' in part) && !('url' in part));
  return { data: object(part.data) };
}

function outcome(value: unknown): ContractOutcome {
  const obj = object(copy(value));
  requireValid(Object.keys(obj).length === 1);
  if (text(obj.toolError)) return { toolError: obj.toolError };
  return { data: object(obj.data) };
}

/**
 * Assert one read-only scenario over MCP, WebMCP and A2A 1.0, in order.
 * Fails fast, checking state even when dispatch throws. Use disposable fixtures
 * and blocked payment transports. This checks for effects, it cannot roll them back.
 */
export async function runReadOnlyContract(test: ReadOnlyContract): Promise<readonly ContractProtocol[]> {
  let protocol: ContractProtocol | 'setup' = 'setup';
  let stage: ContractStage = 'setup';
  try {
    const { tool } = test;
    requireValid(text(tool) && typeof test.observe === 'function' && typeof test.exchange === 'function' &&
      typeof test.webMcp === 'function' && (test.project === undefined || typeof test.project === 'function'));
    const input = object(copy(test.input));
    const expected = snapshot(test.expected);
    const passed: ContractProtocol[] = [];
    let baseline: string | undefined;
    for (const route of ['mcp', 'webmcp', 'a2a'] as const) {
      protocol = route;
      stage = 'before';
      const before = snapshot(await test.observe());
      baseline ??= before;
      stage = 'state';
      requireValid(before === baseline);
      const args = copy(input) as Fields;
      const id = crypto.randomUUID();
      let reply: ContractOutcome | ContractResponse;
      try {
        stage = 'invoke';
        reply = route === 'webmcp' ? await test.webMcp(tool, args)
          : await test.exchange(request(tool, args, route === 'mcp', id));
      } finally {
        const previous = stage;
        stage = 'after';
        const after = snapshot(await test.observe());
        stage = 'state';
        requireValid(after === before);
        stage = previous;
      }
      stage = 'response';
      const result = outcome(route === 'webmcp' ? reply : decode(reply as ContractResponse, id, route === 'mcp'));
      stage = 'project';
      const actual = snapshot(test.project ? await test.project(result) : result.data);
      stage = 'expect';
      requireValid(actual === expected);
      passed.push(route);
    }
    return passed;
  } catch {
    throw new ContractFailure(protocol, stage);
  }
}
