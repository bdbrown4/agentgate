import type { FederatedMcp, FederationSource } from '../federation/types.ts';
import { importOpenApiTools } from '../importers/openapi.ts';
import { parseJsonObject } from '../strict-json.ts';
import type { McpTool } from '../surfaces/mcp.ts';
import { array, object, requireValue } from './config.ts';

const maxBytes = 1024 * 1024;
async function jsonResult(res: Response) {
  const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  const reader = res.body?.getReader();
  try {
    if (!res.ok || !reader || !(type === 'application/json' || type.endsWith('+json')) ||
        Number(res.headers.get('content-length')) > maxBytes) throw new Error();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxBytes) throw new Error();
      chunks.push(value);
    }
    return parseJsonObject(Buffer.concat(chunks));
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

// The importer handles OpenAPI schema conversion. Connect deliberately accepts a
// smaller transport contract. No header/cookie arguments or server overrides.
export function apiTools(document: Record<string, unknown>, src: FederationSource,
  selected: FederatedMcp['tools']): McpTool[] {
  requireValue(typeof document.openapi === 'string' && /^3\.[01](?:\.\d+)?$/.test(document.openapi),
    'Expected an OpenAPI 3.0 or 3.1 document');
  const paths = object(document.paths, 'OpenAPI paths');
  const base = src.url.replace(/\/+$/, '');
  return Object.entries(selected).map(([id, policy]) => {
    const matches = Object.entries(paths).flatMap(([path, value]) => {
      const item = object(value, 'path item');
      return Object.entries(item).filter(([, op]) => op && typeof op === 'object' &&
        (op as { operationId?: unknown }).operationId === id)
        .map(([method, op]) => ({ path, method, item, op: object(op, 'operation') }));
    });
    requireValue(matches.length === 1, 'Expected exactly one OpenAPI operation for ' + id);
    const { path, method, item, op } = matches[0];
    requireValue((method === 'get' || method === 'post') &&
      /^\/(?:[A-Za-z0-9_.~-]+|\{[a-zA-Z0-9_]+\})(?:\/(?:[A-Za-z0-9_.~-]+|\{[a-zA-Z0-9_]+\}))*\/?$/.test(path) &&
      !path.split('/').some(part => part === '.' || part === '..'), 'Expected a supported GET or POST path');
    const params = [...array(item.parameters, 'path parameters'), ...array(op.parameters, 'operation parameters')];
    const variables = new Set<string>();
    const slots = [...path.matchAll(/\{(\w+)\}/g)].map(match => match[1]);
    const pathNames: string[] = [];
    for (const value of params) {
      const p = object(value, 'parameter');
      requireValue(!p.$ref && (p.in === 'path' || p.in === 'query') && typeof p.name === 'string' &&
        /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(p.name) && p.name !== 'body' && !variables.has(p.name) &&
        (p.in !== 'path' || path.includes('{' + p.name + '}')), 'Use unique inline query or path parameters');
      variables.add(p.name);
      if (p.in === 'path') pathNames.push(p.name);
    }
    requireValue(slots.length === pathNames.length && slots.every(name => pathNames.includes(name)) &&
      new Set(slots).size === slots.length, 'Declare each path variable exactly once');
    const body = op.requestBody === undefined ? undefined : object(op.requestBody, 'request body');
    requireValue(!body || (method === 'post' && object(body.content, 'request content')['application/json']),
      'Only POST supports an application/json request body');
    const [tool] = importOpenApiTools({
      document, baseUrl: base, filter: entry => entry.operationId === id,
      async fetch(input, init) {
        const target = new URL(String(input));
        // Reject unresolved variables and encoded separators, including double-encoding.
        if (!init?.signal || !/^[a-zA-Z0-9._~/-]+$/.test(target.pathname) ||
            target.origin !== new URL(base).origin || !target.href.startsWith(base + '/') ||
            init.method !== method.toUpperCase() || (!body && init.body != null)) throw new Error();
        const headers = new Headers(await src.headers?.());
        headers.set('accept', 'application/json');
        if (init.body != null) {
          if (typeof init.body !== 'string') throw new Error();
          parseJsonObject(Buffer.from(init.body));
          headers.set('content-type', 'application/json');
        }
        const res = await src.fetch!(target, { ...init, headers });
        return Response.json(await jsonResult(res));
      },
    });
    requireValue(tool, 'OpenAPI import failed');
    return {
      ...tool, ...policy, name: src.namespace + '__' + id, timeoutMs: src.timeoutMs,
      inputSchema: { ...tool.inputSchema, type: 'object', additionalProperties: false },
      async handler(args, ctx) {
        try {
          for (const key of pathNames) {
            const value = args[key];
            if ((typeof value !== 'string' && typeof value !== 'number') ||
              !/^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$/.test(String(value))) throw new Error();
          }
          if (Object.hasOwn(args, 'body') && (!body || !args.body || typeof args.body !== 'object' ||
            Array.isArray(args.body))) throw new Error();
          const result = await tool.handler(args, ctx);
          return { ...result, structuredContent: JSON.parse(result.content[0].text!) };
        } catch {
          return { isError: true, content: [{ type: 'text', text: 'The upstream API could not complete the request.' }] };
        }
      },
    };
  });
}
