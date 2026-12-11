// The chat sidecar: a tiny proxy that holds the SubQ key and exposes a
// locked-down demo inference endpoint to the static showcase.
//
//   browser (Pages)  ->  this worker  ->  api.subq.ai
//
// It is a plain fetch handler, so it runs on Cloudflare Workers, Deno
// Deploy or a Node server unchanged. Nothing here is a general-purpose
// inference relay: the model is pinned, the tools are an allowlist with
// canonical schemas, the token cap is enforced, and the caller's budget
// is metered per client. The key lives only in the environment.

import { chatSystem } from '../prompt.ts';

export interface Env {
  SUBQ_API_KEY?: string;
  SUBQ_BASE_URL?: string;
  SUBQ_MODEL?: string;
  /** Comma-separated origins allowed to call the sidecar. */
  ALLOWED_ORIGINS?: string;
  /** Inference requests allowed per client per minute. */
  PER_MINUTE?: string;
  /** Hard daily cap for the whole isolate. */
  DAILY_BUDGET?: string;
  /** Cap on max_tokens for any single reply. */
  MAX_TOKENS?: string;
  /** Optional KV namespace: makes the daily budget shared across isolates. */
  CHAT_KV?: { get(key: string): Promise<string | null>; put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> };
}

const DEFAULT_ORIGIN = 'https://bdbrown4.github.io';

// The demo may only use these tools, with these exact schemas - a client
// cannot widen them or smuggle in its own.
const TOOLS: Record<string, { description: string; parameters: Record<string, unknown> }> = {
  search_products: {
    description: 'Search the Mentor Kitchen Supply catalog by name, category or keyword.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name, category or keyword fragment.' },
        maxPrice: { type: 'number', description: 'Only products at or below this price.' },
      },
    },
  },
  get_product: {
    description: 'Get one product by id.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  list_categories: {
    description: 'List the catalog categories with product counts.',
    parameters: { type: 'object', properties: {} },
  },
};

const LIMITS = { maxMessages: 24, maxCharsPerMessage: 4000, maxTotalChars: 24_000, maxBodyBytes: 64 * 1024 };
const ROLES = new Set(['system', 'user', 'assistant', 'tool']);

interface Bucket { count: number; resetAt: number }

const perClient = new Map<string, Bucket>();
let daily = { day: '', count: 0 };
let calls = 0;

const num = (value: string | undefined, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

function cors(origin: string | null, allowed: string[], pna = false): Record<string, string> {
  const ok = origin && allowed.includes(origin) ? origin : allowed[0] ?? DEFAULT_ORIGIN;
  return {
    'access-control-allow-origin': ok,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization',
    // Chrome asks first when a public page calls a private-network address
    // (e.g. the ts.net name resolving to the tailnet IP on a tailnet device).
    ...(pna ? { 'access-control-allow-private-network': 'true' } : {}),
    'access-control-max-age': '86400',
    vary: 'origin',
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });

function clientId(request: Request): string {
  // Only Cloudflare's own header is trustworthy; X-Forwarded-For is
  // client-writable and would give every request a fresh bucket.
  return request.headers.get('cf-connecting-ip') ?? 'local';
}

/**
 * Fixed-window meter. The per-minute bucket is per isolate (a speed bump);
 * the daily budget is shared through KV when the binding exists, so it is a
 * real cap across isolates.
 */
async function meter(id: string, perMinute: number, dailyBudget: number, env: Env): Promise<{ ok: true; remaining: number; resetAt: number } | { ok: false; retryAfterMs: number; scope: 'minute' | 'day' }> {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const kv = env.CHAT_KV;
  let dailyCount = daily.count;
  if (kv) {
    const stored = await kv.get(`daily:${day}`);
    dailyCount = stored ? Number(stored) : 0;
  } else if (daily.day !== day) {
    daily = { day, count: 0 };
  }

  let bucket = perClient.get(id);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + 60_000 };
    perClient.set(id, bucket);
  }
  if (bucket.count >= perMinute) return { ok: false, retryAfterMs: bucket.resetAt - now, scope: 'minute' };
  if (dailyCount >= dailyBudget) return { ok: false, retryAfterMs: 60_000, scope: 'day' };

  bucket.count += 1;
  if (kv) {
    await kv.put(`daily:${day}`, String(dailyCount + 1), { expirationTtl: 2 * 86_400 });
  } else {
    daily = { day, count: dailyCount + 1 };
  }
  if (perClient.size > 2000) {
    for (const [key, value] of perClient) if (value.resetAt <= now) perClient.delete(key);
  }
  return { ok: true, remaining: perMinute - bucket.count, resetAt: bucket.resetAt };
}

interface ChatBody { messages?: unknown; tools?: unknown; stream?: unknown; max_tokens?: unknown }

/** Validate the conversation and rebuild the request we are willing to forward. */
function buildUpstream(body: ChatBody, model: string, maxTokens: number): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
  if (!Array.isArray(body.messages) || !body.messages.length) return { ok: false, error: 'messages is required' };
  if (body.messages.length > LIMITS.maxMessages) return { ok: false, error: `at most ${LIMITS.maxMessages} messages` };

  let total = 0;
  // The system prompt is ours. A caller-supplied one is dropped, otherwise
  // anyone could turn the shop agent into a general-purpose relay.
  const messages: Record<string, unknown>[] = [{ role: 'system', content: chatSystem }];
  for (const raw of body.messages as Record<string, unknown>[]) {
    const role = String(raw?.role ?? '');
    if (!ROLES.has(role)) return { ok: false, error: `bad role ${role}` };
    if (role === 'system') continue;
    const content = raw?.content;
    if (content !== null && typeof content !== 'string') return { ok: false, error: 'content must be text' };
    if (typeof content === 'string') {
      if (content.length > LIMITS.maxCharsPerMessage) return { ok: false, error: 'a message is too long' };
      total += content.length;
    }
    const message: Record<string, unknown> = { role, content: content ?? null };
    if (role === 'assistant' && Array.isArray(raw.tool_calls)) {
      message.tool_calls = (raw.tool_calls as Record<string, unknown>[]).slice(0, 4).map((call) => {
        const fn = (call?.function ?? {}) as Record<string, unknown>;
        return {
          id: String(call?.id ?? ''),
          type: 'function',
          function: { name: String(fn.name ?? '').slice(0, 64), arguments: String(fn.arguments ?? '{}').slice(0, 2000) },
        };
      });
    }
    if (role === 'tool') message.tool_call_id = String(raw.tool_call_id ?? '').slice(0, 128);
    messages.push(message);
  }
  if (total > LIMITS.maxTotalChars) return { ok: false, error: 'conversation too large' };

  const tools = Array.isArray(body.tools)
    ? (body.tools as Record<string, unknown>[])
        .map((t) => String((t?.function as Record<string, unknown> | undefined)?.name ?? (t as Record<string, unknown>)?.name ?? ''))
        .filter((name, i, all) => TOOLS[name] && all.indexOf(name) === i)
        .map((name) => ({ type: 'function', function: { name, ...TOOLS[name] } }))
    : [];

  const payload: Record<string, unknown> = {
    model,
    messages,
    reasoning_effort: 'low',
    max_tokens: Math.min(num(String(body.max_tokens ?? ''), maxTokens), maxTokens),
  };
  if (tools.length) payload.tools = tools;
  if (body.stream === true) payload.stream = true;
  return { ok: true, payload };
}

export default {
  async fetch(request: Request, env: Env = {}): Promise<Response> {
    calls += 1;
    const url = new URL(request.url);
    const allowed = (env.ALLOWED_ORIGINS ?? DEFAULT_ORIGIN).split(',').map((s) => s.trim()).filter(Boolean);
    const origin = request.headers.get('origin');
    const headers = cors(origin, allowed);
    const model = env.SUBQ_MODEL ?? 'subq-savant-1.4';

    if (request.method === 'OPTIONS') {
      const pna = request.headers.get('access-control-request-private-network') === 'true';
      return new Response(null, { status: 204, headers: cors(origin, allowed, pna) });
    }

    if (url.pathname === '/health') {
      return json(200, {
        ok: true,
        model,
        configured: Boolean(env.SUBQ_API_KEY),
        perMinute: num(env.PER_MINUTE, 6),
        calls,
      }, headers);
    }

    if (url.pathname !== '/v1/chat/completions' && url.pathname !== '/v1/chat') {
      return json(404, { error: 'not_found' }, headers);
    }
    if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, headers);

    // Every caller must come from an allowed origin (browsers always send
    // one). This is a speed bump, not authentication - the real limits are
    // the pinned model, the tool allowlist and the meter.
    if (!origin || !allowed.includes(origin)) return json(403, { error: 'origin_not_allowed' }, headers);

    if (!env.SUBQ_API_KEY) return json(503, { error: 'not_configured' }, headers);

    const limited = await meter(clientId(request), num(env.PER_MINUTE, 6), num(env.DAILY_BUDGET, 300), env);
    const limitHeaders = {
      ...headers,
      'x-ratelimit-limit': String(num(env.PER_MINUTE, 6)),
      ...(limited.ok ? { 'x-ratelimit-remaining': String(limited.remaining), 'x-ratelimit-reset': String(Math.ceil(limited.resetAt / 1000)) } : {}),
    };
    if (!limited.ok) {
      const retry = Math.max(1, Math.ceil(limited.retryAfterMs / 1000));
      return json(429, { error: 'rate_limited', scope: limited.scope, retryAfterMs: limited.retryAfterMs }, { ...limitHeaders, 'retry-after': String(retry) });
    }

    const raw = await request.text();
    if (raw.length > LIMITS.maxBodyBytes) return json(413, { error: 'body_too_large' }, limitHeaders);
    let body: ChatBody;
    try {
      body = JSON.parse(raw) as ChatBody;
    } catch {
      return json(400, { error: 'invalid_json' }, limitHeaders);
    }
    const built = buildUpstream(body, model, num(env.MAX_TOKENS, 700));
    if (!built.ok) return json(400, { error: 'bad_request', message: built.error }, limitHeaders);

    const base = (env.SUBQ_BASE_URL ?? 'https://api.subq.ai/v1').replace(/\/+$/, '');
    let upstream: Response;
    try {
      upstream = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.SUBQ_API_KEY}` },
        body: JSON.stringify(built.payload),
        signal: AbortSignal.timeout(90_000),
      });
    } catch {
      return json(502, { error: 'upstream_unreachable' }, limitHeaders);
    }

    if (!upstream.ok) {
      // Deliberately opaque: no upstream body, headers or key material.
      await upstream.body?.cancel();
      return json(upstream.status === 429 ? 429 : 502, { error: upstream.status === 429 ? 'upstream_rate_limited' : 'upstream_error' }, limitHeaders);
    }

    if (built.payload.stream === true) {
      return new Response(upstream.body, {
        status: 200,
        headers: { ...limitHeaders, 'content-type': 'text/event-stream; charset=utf-8' },
      });
    }

    const payload = await upstream.json() as { choices?: { message?: Record<string, unknown> }[] };
    const upstreamMessage = payload.choices?.[0]?.message;
    if (!upstreamMessage) return json(502, { error: 'upstream_error' }, limitHeaders);
    // Re-emit only what a client needs - never the reasoning trace or other extras.
    const message: Record<string, unknown> = { role: upstreamMessage.role ?? 'assistant', content: upstreamMessage.content ?? null };
    if (Array.isArray(upstreamMessage.tool_calls)) message.tool_calls = upstreamMessage.tool_calls;
    return json(200, { choices: [{ index: 0, message }] }, limitHeaders);
  },
};
