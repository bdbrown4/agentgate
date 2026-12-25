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
import { validateJsonSchema, type JsonSchema } from '../validate.ts';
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

type Schema = JsonSchema | boolean;
type ResolvedParameter = Omit<OpenApiParameter, 'schema'> & { schema: Schema };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Resolve the URI fragment before decoding JSON pointer segments. */
function resolvePointer(root: OpenApiDocument, ref: unknown): unknown {
  if (typeof ref !== 'string' || !ref.startsWith('#')) throw new Error('Expected a local OpenAPI reference');
  let pointer: string;
  try { pointer = decodeURIComponent(ref.slice(1)); }
  catch { throw new Error('Malformed OpenAPI reference'); }
  if (!pointer.startsWith('/') || /~(?![01])/.test(pointer)) throw new Error('Invalid OpenAPI reference');
  let current: unknown = root;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key) ||
        (Array.isArray(current) && !/^(?:0|[1-9][0-9]*)$/.test(key))) {
      throw new Error('Unresolved OpenAPI reference ' + cleanMetadata(ref, 256));
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

// Parameter and requestBody declarations must resolve to complete objects.
// Only schema references can be recursive, or point to a boolean.
function declaration(value: unknown, root: OpenApiDocument): Record<string, unknown> {
  const seen = new Set<unknown>();
  while (record(value)) {
    if (!Object.hasOwn(value, '$ref')) return value;
    if (seen.size >= 64 || seen.has(value)) throw new Error('Cyclic or deeply nested OpenAPI declaration');
    seen.add(value);
    value = resolvePointer(root, value.$ref);
  }
  throw new Error('Expected an OpenAPI declaration object');
}

const schemaMaps = new Set(['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas']);
const schemaLists = new Set(['allOf', 'oneOf', 'anyOf', 'prefixItems']);
const schemaFields = new Set(['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains',
  'propertyNames', 'unevaluatedProperties', 'unevaluatedItems']);

/** Copy data literals intact and expand only references in schema positions. */
function inlineSchema(value: unknown, root: OpenApiDocument, legacy: boolean): Schema {
  let left = 100_000;
  const visiting = new Set<unknown>();
  function walk(node: unknown, depth: number, schema: boolean): unknown {
    if (depth > 64 || --left < 0) throw new Error('OpenAPI reference expansion exceeds the import limit');
    const data = (item: unknown) => walk(item, depth + 1, false);
    const child = (item: unknown) => walk(item, depth + 1, true);
    if (!schema) {
      if (Array.isArray(node)) return node.map(data);
      if (record(node)) return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, data(v)]));
      return node;
    }
    if (typeof node === 'boolean') return node;
    if (!record(node)) throw new Error('Expected an OpenAPI schema object or boolean');
    let reference: unknown;
    if (Object.hasOwn(node, '$ref')) {
      const target = resolvePointer(root, node.$ref);
      if (visiting.has(target)) return {};
      visiting.add(target);
      reference = child(target);
      visiting.delete(target);
      if (legacy || Object.keys(node).length === 1) return reference;
    }
    const fields = Object.fromEntries(Object.entries(node).filter(([key]) => key !== '$ref').map(([key, field]) => {
      if (schemaMaps.has(key) && record(field)) {
        return [key, Object.fromEntries(Object.entries(field).map(([k, v]) => [k, child(v)]))];
      }
      if (schemaLists.has(key) && Array.isArray(field)) return [key, field.map(child)];
      return [key, schemaFields.has(key) ? child(field) : data(field)];
    }));
    // In 3.1 a sibling adds a constraint. An overlay can silently discard
    // a maximum or an entire list of required properties from the target.
    return reference === undefined ? fields : { allOf: [reference, fields] };
  }
  return walk(value, 0, true) as Schema;
}

// A declaration and the corresponding required list can live in different
// branches. Treat any field marked readOnly as server-owned across the group.
function* branches(value: Schema): Generator<JsonSchema> {
  if (typeof value === 'boolean') return;
  yield value;
  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    if (value[key] === undefined) continue;
    if (!Array.isArray(value[key]) || !value[key].length) throw new Error('Expected a nonempty OpenAPI ' + key);
    for (const child of value[key]) yield* branches(child);
  }
}

/** Project a fresh body schema and return a small dispatch guard for direct calls. */
function requestFields(schema: Schema): Schema | undefined {
  if (typeof schema === 'boolean') return;
  const group = [...branches(schema)];
  if (group.some(node => node.readOnly === true)) return false;
  const blocked = new Set<string>();
  for (const node of group) {
    if (node.properties !== undefined && !record(node.properties)) throw new Error('Invalid OpenAPI properties');
    for (const [name, field] of Object.entries(node.properties ?? {})) {
      if ([...branches(field)].some(part => part.readOnly === true)) blocked.add(name);
    }
  }
  const checks: JsonSchema[] = [];
  for (const node of group) {
    const check: JsonSchema = {};
    const properties: Record<string, Schema> = Object.create(null);
    for (const [name, field] of Object.entries(node.properties ?? {})) {
      if (blocked.has(name)) {
        delete node.properties![name];
      } else {
        const child = requestFields(field);
        if (child !== undefined) properties[name] = child;
      }
    }
    if (blocked.size && node.required !== undefined) {
      if (!Array.isArray(node.required)) throw new Error('Invalid OpenAPI required list');
      node.required = node.required.filter(name => !blocked.has(name));
      if (!node.required.length) delete node.required;
    }
    for (const key of ['items', 'additionalProperties'] as const) {
      const field = node[key];
      if (field === undefined) continue;
      const child = requestFields(field);
      if (child !== undefined) check[key] = child;
    }
    if (check.additionalProperties !== undefined) {
      for (const name of Object.keys(node.properties ?? {})) properties[name] ??= true;
    }
    if (Object.keys(properties).length) check.properties = properties;
    if (Object.keys(check).length) checks.push(check);
  }
  if (blocked.size) {
    const deny = { properties: Object.fromEntries([...blocked].map(key => [key, false])) };
    // Removing the field from properties alone still allows it as an extra.
    if (schema.additionalProperties !== false) schema.allOf = [...schema.allOf ?? [], deny];
    checks.push(deny);
  }
  return checks.length > 1 ? { allOf: checks } : checks[0];
}

const token = /^[!#$%&'*+.^_\x60|~a-zA-Z0-9-]+$/;
const transportHeaders = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'content-type',
  'content-encoding', 'upgrade', 'trailer', 'te']);

function parametersFor(root: OpenApiDocument, shared: unknown, own: unknown,
  sensitive: boolean, legacy: boolean): ResolvedParameter[] {
  const byLocation = new Map<string, ResolvedParameter>();
  for (const list of [shared, own]) {
    if (list == null) continue;
    if (!Array.isArray(list)) throw new Error('Expected an array of OpenAPI parameters');
    for (const input of list) {
      const raw = declaration(input, root);
      const { name, in: location } = raw;
      if (typeof name !== 'string' || !name.trim()) throw new Error('Missing OpenAPI parameter name');
      if (location === 'cookie') continue;
      if (location !== 'query' && location !== 'path' && location !== 'header') {
        throw new Error('Unsupported OpenAPI parameter location');
      }
      const key = location === 'header' ? name.toLowerCase() : name;
      if (location === 'header') {
        if (!token.test(name)) throw new Error('Invalid OpenAPI header name');
        if (transportHeaders.has(key) || (!sensitive && SENSITIVE_HEADERS.has(key))) continue;
      }
      if (raw.required !== undefined && typeof raw.required !== 'boolean') throw new Error('Invalid OpenAPI parameter requirement');
      const schema = raw.schema === undefined ? { type: 'string' } : inlineSchema(raw.schema, root, legacy);
      byLocation.set(location + ':' + key, { ...raw, name, in: location, schema });
    }
  }
  return [...byLocation.values()];
}

function jsonMedia(content: unknown): { type: string; part: Record<string, unknown> } {
  if (!record(content)) throw new Error('Missing OpenAPI request body content');
  let selected: { type: string; part: Record<string, unknown> } | undefined;
  for (const [type, part] of Object.entries(content)) {
    if (!record(part) || /[^\x20-\x7e]/.test(type) || type.includes('*')) continue;
    const [mime, ...options] = type.toLowerCase().split(';').map(s => s.trim());
    const names = mime.split('/');
    if (names.length !== 2 || !names.every(name => token.test(name))) continue;
    if (!options.every(option => {
      const at = option.indexOf('=');
      if (at < 1) return false;
      const name = option.slice(0, at).trim(), value = option.slice(at + 1).trim();
      return token.test(name) && (token.test(value) || /^"[^"]*"$/.test(value)) &&
        (name !== 'charset' || /^"?utf-?8"?$/.test(value));
    })) continue;
    if (mime === 'application/json') return { type, part };
    if (mime.endsWith('+json') && names[1].length > 5) selected ??= { type, part };
  }
  if (!selected) throw new Error('Only JSON or +json OpenAPI request bodies are supported');
  return selected;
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

function checkSerialization(p: ResolvedParameter): void {
  const query = p.in === 'query';
  const isType = (schema: JsonSchema | boolean | undefined, name: string) =>
    !!schema && typeof schema === 'object' &&
    (Array.isArray(schema.type) ? schema.type.includes(name) : schema.type === name);
  const incompatible = [...branches(p.schema)].some(schema => isType(schema, 'object') ||
    (isType(schema, 'array') && (!query || p.explode === false ||
      (schema.items !== undefined && [...branches(schema.items)].some(child =>
        isType(child, 'object') || isType(child, 'array'))))));
  if (p.content !== undefined || (p.style !== undefined && p.style !== (query ? 'form' : 'simple')) ||
      (p.explode !== undefined && typeof p.explode !== 'boolean') ||
      (p.allowReserved !== undefined && p.allowReserved !== false) || incompatible) {
    throw new Error('Unsupported OpenAPI parameter serialization. Use scalars or exploded form query arrays.');
  }
}

function scalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'boolean' ||
    (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));
}

export function importOpenApiTools(options: OpenApiImportOptions): McpTool[] {
  const { document: source } = options;
  const document = typeof source === 'string'
    ? options.parseDocument
      ? options.parseDocument(source)
      : (() => { throw new Error('document is a raw string: pass parseDocument (e.g. a YAML parser) or hand in the parsed object'); })()
    : source;
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw new Error('Expected an OpenAPI object');
  if (Object.hasOwn(document, 'swagger')) throw new Error('Swagger 2.0 is not supported. Use OpenAPI 3.');
  const doFetch = options.fetch ?? globalThis.fetch;
  const legacy = typeof document.openapi === 'string' && /^3\.0(?:\.|$)/.test(document.openapi);
  const base = (options.baseUrl ?? document.servers?.[0]?.url ?? '').replace(/\/+$/, '');
  const tools: McpTool[] = [];
  const names = new Set<string>();
  const routes = Object.entries(document.paths ?? {}).filter(([p]) => p.startsWith('/'))
    .map(([path, item]) => ({ path, item, parts: segments(path), template: path.includes('{') }));

  for (const [path, item] of Object.entries(document.paths ?? {})) {
    if (!path.startsWith('/') || !item || typeof item !== 'object') continue;
    const sharedParameters = (item as { parameters?: unknown[] }).parameters ?? [];
    for (const method of METHODS) {
      const operation = (item as Record<string, unknown>)[method] as OpenApiOperation | undefined;
      if (!operation || typeof operation !== 'object') continue;
      const operationId = typeof operation.operationId === 'string' && operation.operationId.trim()
        ? operation.operationId : undefined;
      if (options.filter && !options.filter({ method, path, operationId })) continue;

      const name = sanitize(options.name?.({ method, path, operationId }) ?? operationId ?? `${method}_${path}`);
      if (names.has(name)) throw new Error(`duplicate tool name: ${name}`);
      names.add(name);

      const parameters = parametersFor(document, sharedParameters, operation.parameters,
        options.includeSensitiveHeaders === true, legacy);
      const properties: Record<string, Schema> = Object.create(null);
      const required: string[] = [];
      for (const parameter of parameters) {
        checkSerialization(parameter);
        if (Object.hasOwn(properties, parameter.name)) throw new Error('Ambiguous OpenAPI parameter name');
        const field = parameter.schema;
        if (typeof field === 'object' && parameter.description) field.description = parameter.description;
        properties[parameter.name] = field;
        if (parameter.required || parameter.in === 'path') required.push(parameter.name);
      }

      let mediaType: string | undefined;
      let guard: Schema | undefined;
      if (operation.requestBody !== undefined) {
        const body = declaration(operation.requestBody, document);
        // Fetch cannot send GET bodies. Never advertise one to the caller.
        if (method !== 'get') {
          if (Object.hasOwn(properties, 'body')) throw new Error('Reserved OpenAPI body parameter');
          if (body.required !== undefined && typeof body.required !== 'boolean') throw new Error('Invalid OpenAPI body requirement');
          const { type, part } = jsonMedia(body.content);
          mediaType = type;
          const schema = part.schema === undefined ? { type: 'object' } : inlineSchema(part.schema, document, legacy);
          guard = requestFields(schema);
          properties.body = schema;
          if (body.required === true) required.push('body');
        }
      }

      const copy = typeof operation.summary === 'string' && operation.summary.trim() ? operation.summary : operation.description;
      const description = cleanMetadata(typeof copy === 'string' && copy.trim() ? copy : `${method.toUpperCase()} ${path}`);

      const inputSchema: JsonSchema & { type: 'object' } = { type: 'object', properties, ...(required.length ? { required } : {}) };

      const source = { method, path, operationId };
      const scopes = options.scopes?.(source);
      tools.push({
        name,
        description,
        inputSchema: normalizeSchema(inputSchema, legacy) as typeof inputSchema,
        ...(options.requireApproval?.(source) ? { requiresApproval: true } : {}),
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
                Array.isArray(value) && value.every(scalar))) {
              throw new Error('Expected a scalar parameter or exploded query array. Use strings for integers outside the safe range.');
            }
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
          let body: string | undefined;
          if (mediaType !== undefined && Object.hasOwn(args, 'body') && args.body !== undefined) {
            if (guard !== undefined && validateJsonSchema(guard, args.body)) {
              throw new Error('OpenAPI request includes a read-only field');
            }
            parameterHeaders['content-type'] = mediaType;
            body = JSON.stringify(args.body);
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
          if (body !== undefined) init.body = body;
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
