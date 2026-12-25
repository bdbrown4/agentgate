// ── OpenAPI importer ─────────────────────────────────────────────────
//
// Turns a parsed OpenAPI 3.x document into MCP tools - zero dependencies,
// so YAML parsing stays with the host (pass in the parsed object).
//
// SECURITY: the caller's credentials are NEVER forwarded upstream. The
// only headers sent are the ones the host configures here (or that the
// document itself declares as ordinary header parameters, which are
// skipped for authorization/cookie unless explicitly opted in).

import type { McpTool } from '../surfaces/mcp.ts';
import type { JsonSchema } from '../validate.ts';
import { cleanMetadata } from '../metadata.ts';

export interface OpenApiParameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie' | string;
  required?: boolean;
  description?: string;
  schema?: JsonSchema;
  style?: string;
  explode?: boolean;
  allowReserved?: boolean;
  content?: unknown;
  $ref?: string;
}

export interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: unknown[];
  requestBody?: unknown;
  responses?: Record<string, unknown>;
}

export interface OpenApiDocument {
  openapi?: string;
  swagger?: string;
  info?: { title?: string; version?: string };
  servers?: { url: string }[];
  paths?: Record<string, Record<string, unknown> | undefined>;
  components?: Record<string, unknown>;
}

export interface UpstreamAuth {
  /** Header to set. Default 'authorization'. */
  header?: string;
  /** Header value, or a function that produces it (may be async, e.g. fetch a secret). */
  value: string | (() => string | Promise<string>);
}

export interface OpenApiImportOptions {
  /**
   * The OpenAPI document: parsed, or raw text when `parseDocument` is given
   * (agentgate is zero-dependency, so YAML parsing is the host's choice).
   */
  document: OpenApiDocument | string;
  /** Parse a raw document (e.g. with a YAML parser). Required for string documents. */
  parseDocument?: (raw: string) => OpenApiDocument;
  /** Override the document's server URL (e.g. an internal address). */
  baseUrl?: string;
  /** Only import operations this returns true for. */
  filter?: (operation: { method: string; path: string; operationId?: string }) => boolean;
  /** Rename a tool. Default: operationId, else a slug of method + path. */
  name?: (operation: { method: string; path: string; operationId?: string }) => string;
  /**
   * Headers added to every upstream request - the only way upstream
   * credentials are supplied. Never the calling agent's token.
   */
  headers?: Record<string, string> | ((operation: { method: string; path: string }) => Record<string, string>);
  /** Import declared authorization/cookie header parameters too. Default false. */
  includeSensitiveHeaders?: boolean;
  /** fetch to use. Default: globalThis.fetch. */
  fetch?: typeof fetch;
  /**
   * Credential the host attaches to every upstream call, e.g.
   * `{ value: () => getVaultSecret('orders-api') }`. The agent's own token is
   * never forwarded upstream: only what the host configures here is sent.
   */
  upstreamAuth?: UpstreamAuth;
  /** Mark imported tools that need a human's approval, per operation. */
  requireApproval?: (operation: { method: string; path: string; operationId?: string }) => boolean;
  /**
   * Scopes an imported tool requires, per operation - pair with an explicit
   * access policy so nothing imported is silently public.
   */
  scopes?: (operation: { method: string; path: string; operationId?: string }) => string[];
  /** Explicitly allow anonymous calls for selected operations. Scopes take precedence. */
  public?: (operation: { method: string; path: string; operationId?: string }) => boolean;
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'set-cookie']);

const sanitize = (name: string) =>
  name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'tool';

/** Resolve a local JSON pointer like '#/components/schemas/Pet'. */
function resolvePointer(root: unknown, ref: string): unknown {
  let current: unknown = root;
  for (const raw of ref.replace(/^#\//, '').split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Inline every local $ref, breaking cycles with an empty schema. */
function inlineRefs(value: unknown, root: unknown, stack: string[] = [], depth = 0, budget = { left: 100_000 }): unknown {
  if (depth > 64 || --budget.left < 0) throw new Error('OpenAPI reference expansion exceeds the import limit');
  const child = (entry: unknown) => inlineRefs(entry, root, stack, depth + 1, budget);
  if (Array.isArray(value)) return value.map(child);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  if (typeof record.$ref === 'string' && record.$ref.startsWith('#/')) {
    if (stack.includes(record.$ref)) return {};
    const target = resolvePointer(root, record.$ref);
    if (target === undefined) return record;
    const { $ref: _ref, ...siblings } = record;
    return inlineRefs({ ...(target as Record<string, unknown>), ...siblings }, root, [...stack, record.$ref], depth + 1, budget);
  }
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, child(entry)]));
}

// Convert schema nodes only. Property names and literal example, default,
// enum and const values can themselves contain words like "nullable".
function normalizeSchema(schema: JsonSchema, legacy: boolean): JsonSchema {
  // Leave malformed schema nodes visible to the validator. Spreading an
  // array here would turn an unsupported tuple into an unconstrained object.
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const result = { ...schema };
  if (typeof schema.title === 'string') result.title = cleanMetadata(schema.title, 256);
  else delete result.title;
  if (typeof schema.description === 'string') result.description = cleanMetadata(schema.description);
  else delete result.description;
  if (legacy) {
    if (schema.nullable === true && typeof schema.type === 'string' && schema.type !== 'null') {
      result.type = [schema.type, 'null'];
    }
    delete result.nullable;
    for (const [inclusive, exclusive] of [['minimum', 'exclusiveMinimum'], ['maximum', 'exclusiveMaximum']] as const) {
      if (schema[exclusive] === false) delete result[exclusive];
      if (schema[exclusive] === true) {
        const bound = schema[inclusive];
        if (typeof bound !== 'number' || !Number.isFinite(bound)) {
          throw new Error(`OpenAPI 3.0 ${exclusive} requires a numeric ${inclusive}`);
        }
        result[exclusive] = bound;
        delete result[inclusive];
      }
    }
  }
  const child = (value: JsonSchema | boolean) =>
    typeof value === 'boolean' ? value : normalizeSchema(value, legacy);
  if (schema.properties) {
    result.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, child(v)]));
  }
  if (schema.items !== undefined) result.items = child(schema.items);
  if (schema.additionalProperties !== undefined) result.additionalProperties = child(schema.additionalProperties);
  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    if (Array.isArray(schema[key])) result[key] = schema[key].map(child);
  }
  if (schema.not && typeof schema.not === 'object') result.not = normalizeSchema(schema.not as JsonSchema, legacy);
  return result;
}

// Match against the whole document, before filtering. A public lookup must not
// resolve to a different operation with a stricter policy or no tool at all.
function segments(path: string): string[] {
  return path.split('/').filter(Boolean).map(part => decodeURIComponent(part).toLowerCase());
}

function matchesSegment(pattern: string, value: string): boolean {
  const start = pattern.indexOf('{');
  if (start < 0) return pattern === value;
  // Mixed segments can contain several variables. Conservatively treat the
  // span between the first and last variable as a wildcard, without a regex.
  const end = pattern.lastIndexOf('}');
  return value.startsWith(pattern.slice(0, start)) && value.endsWith(pattern.slice(end + 1));
}

function checkSerialization(p: OpenApiParameter): void {
  const query = p.in === 'query';
  const isType = (schema: JsonSchema | boolean | undefined, name: string) =>
    !!schema && typeof schema === 'object' &&
    (Array.isArray(schema.type) ? schema.type.includes(name) : schema.type === name);
  const array = isType(p.schema, 'array');
  const items = p.schema?.items;
  if (p.content !== undefined || (p.style !== undefined && p.style !== (query ? 'form' : 'simple')) ||
      (p.explode !== undefined && typeof p.explode !== 'boolean') ||
      (p.allowReserved !== undefined && p.allowReserved !== false) ||
      isType(p.schema, 'object') || (array && (!query || p.explode === false ||
        isType(items, 'object') || isType(items, 'array')))) {
    throw new Error('Unsupported OpenAPI parameter serialization. Use scalars or exploded form query arrays.');
  }
}

function scalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
}

export function importOpenApiTools(options: OpenApiImportOptions): McpTool[] {
  const { document: source } = options;
  const document = typeof source === 'string'
    ? options.parseDocument
      ? options.parseDocument(source)
      : (() => { throw new Error('document is a raw string: pass parseDocument (e.g. a YAML parser) or hand in the parsed object'); })()
    : source;
  const doFetch = options.fetch ?? globalThis.fetch;
  const legacy = document.openapi === '3.0' || document.openapi?.startsWith('3.0.') === true;
  const base = (options.baseUrl ?? document.servers?.[0]?.url ?? '').replace(/\/+$/, '');
  const tools: McpTool[] = [];
  const names = new Set<string>();
  const routes = Object.entries(document.paths ?? {}).filter(([p]) => p.startsWith('/'))
    .map(([path, item]) => ({ path, item, parts: segments(path), template: path.includes('{') }));

  for (const [path, item] of Object.entries(document.paths ?? {})) {
    if (!item || typeof item !== 'object') continue;
    const sharedParameters = (item as { parameters?: unknown[] }).parameters ?? [];
    for (const method of METHODS) {
      const operation = (item as Record<string, unknown>)[method] as OpenApiOperation | undefined;
      if (!operation || typeof operation !== 'object') continue;
      const operationId = operation.operationId;
      if (options.filter && !options.filter({ method, path, operationId })) continue;

      const name = sanitize(options.name?.({ method, path, operationId }) ?? operationId ?? `${method}_${path}`);
      if (names.has(name)) throw new Error(`duplicate tool name: ${name}`);
      names.add(name);

      // Parameters: operation-level wins over path-level, refs inlined.
      const byLocation = new Map<string, OpenApiParameter>();
      for (const input of [...sharedParameters, ...(operation.parameters ?? [])]) {
        const parameter = inlineRefs(input, document) as OpenApiParameter;
        if (!parameter || typeof parameter.name !== 'string') continue;
        const key = parameter.in === 'header' ? parameter.name.toLowerCase() : parameter.name;
        byLocation.set(`${parameter.in}:${key}`, parameter);
      }
      const parameters = [...byLocation.values()]
        .filter((parameter) => parameter.in !== 'cookie')
        .filter(
          (parameter) =>
            !(parameter.in === 'header' && SENSITIVE_HEADERS.has(parameter.name.toLowerCase())) ||
            options.includeSensitiveHeaders === true,
        );

      const properties: Record<string, JsonSchema> = Object.create(null);
      const required: string[] = [];
      for (const parameter of parameters) {
        checkSerialization(parameter);
        properties[parameter.name] = {
          ...(parameter.schema ?? { type: 'string' }),
          ...(parameter.description ? { description: parameter.description } : {}),
        } as JsonSchema;
        if (parameter.required || parameter.in === 'path') required.push(parameter.name);
      }

      // Request body: JSON goes under `body` (no collisions with parameters).
      const requestBody = operation.requestBody
        ? (inlineRefs(operation.requestBody, document) as {
            required?: boolean;
            description?: string;
            content?: Record<string, { schema?: JsonSchema }>;
          })
        : undefined;
      const media = requestBody?.content?.['application/json'] ?? Object.values(requestBody?.content ?? {})[0];
      if (media) {
        properties.body = media.schema ?? { type: 'object' };
        if (requestBody?.required) required.push('body');
      }

      const copy = operation.summary ?? operation.description;
      const description = cleanMetadata(typeof copy === 'string' ? copy : `${method.toUpperCase()} ${path}`);

      const inputSchema: JsonSchema & { type: 'object' } = { type: 'object', properties, ...(required.length ? { required } : {}) };

      const source = { method, path, operationId: operation.operationId };
      const scopes = options.scopes?.(source);
      tools.push({
        name,
        description,
        inputSchema: normalizeSchema(inputSchema, legacy) as typeof inputSchema,
        ...(options.requireApproval?.({ method, path, operationId: operation.operationId }) ? { requiresApproval: true } : {}),
        ...(scopes?.length ? { scopes } : options.public?.(source) === true ? { public: true } : {}),
        handler: async (args: Record<string, unknown>, context) => {
          let resolvedPath = path;
          const query = new URLSearchParams();
          const parameterHeaders: Record<string, string> = Object.create(null);
          for (const parameter of parameters) {
            if (!Object.hasOwn(args, parameter.name)) continue;
            const value = args[parameter.name];
            if (value === undefined || value === null) continue;
            if (!scalar(value) && !(parameter.in === 'query' && parameter.explode !== false &&
                Array.isArray(value) && value.every(scalar))) throw new Error('Unsupported parameter value');
            if (parameter.in === 'path') {
              const text = String(value);
              // Dots are not escaped by encodeURIComponent: a `..` segment
              // would walk the upstream path outside the declared route.
              if (/(^|\/)\.\.?(\/|$)/.test(text)) {
                throw new Error(`path parameter ${parameter.name} must not contain . or .. segments`);
              }
              if (!text || /[/\\\u0000-\u001f\u007f]|%[a-f\d]{2}/i.test(text)) {
                throw new Error('Expected a single unencoded path segment');
              }
              resolvedPath = resolvedPath.replace(`{${parameter.name}}`, encodeURIComponent(text));
            } else if (parameter.in === 'query') {
              if (Array.isArray(value)) for (const entry of value) query.append(parameter.name, String(entry));
              else query.set(parameter.name, String(value));
            } else if (parameter.in === 'header') {
              parameterHeaders[parameter.name.toLowerCase()] = String(value);
            }
          }
          if (resolvedPath.includes('{')) throw new Error('Unresolved path variable');
          const parts = segments(resolvedPath);
          // OpenAPI gives literal operations precedence. Reject a template
          // that also matches another template, even for filtered-out paths.
          for (const route of routes) {
            if (route.path === path || route.parts.length !== parts.length ||
                (!route.item?.[method] && !route.item?.$ref) || (route.template && !path.includes('{'))) continue;
            if (route.parts.every((pattern, i) => matchesSegment(pattern, parts[i]))) {
              throw new Error('Request does not resolve to a unique OpenAPI operation');
            }
          }
          // Host-configured headers win over document-declared parameters:
          // upstream routes and credentials stay under host control.
          const headers = parameterHeaders;
          const configured = typeof options.headers === 'function' ? options.headers({ method, path }) : options.headers;
          for (const [key, value] of Object.entries(configured ?? {})) headers[key.toLowerCase()] = value;
          const qs = query.toString();
          if (options.upstreamAuth) {
            const upstream = options.upstreamAuth;
            const value = typeof upstream.value === 'function' ? await upstream.value() : upstream.value;
            headers[(upstream.header ?? 'authorization').toLowerCase()] = value;
          }
          const url = `${base}${resolvedPath}${qs ? `?${qs}` : ''}`;
          const init: RequestInit = { method: method.toUpperCase(), headers, signal: context.signal, redirect: 'error', credentials: 'omit' };
          if (media && Object.hasOwn(args, 'body') && args.body !== undefined) {
            headers['content-type'] ??= 'application/json';
            init.body = typeof args.body === 'string' ? args.body : JSON.stringify(args.body);
          }
          const response = await doFetch(url, init);
          const text = await response.text();
          return {
            content: [{ type: 'text', text: response.ok ? text : `HTTP ${response.status} ${response.statusText}\n\n${text}` }],
            ...(response.ok ? {} : { isError: true }),
          };
        },
      });
    }
  }

  return tools;
}
