import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { agentDiscoveryHeaders, agentHeadTags, markdownHeaders, nodeHandler, prefersMarkdown } from '../../sdks/typescript/src/index.ts';
import { catalogMarkdown, renderShop } from './shop-page.ts';
import { subqInfer } from './brain.ts';
import { auditEvents, chatEnabled, chatLimit, configureChat, gateway, orders, placeOrder, products, streamChat, subscribeAudit, taskStore } from './gateway.ts';
import { money, moneyFormat } from '../../sdks/typescript/src/payments/money.ts';
import { PaymentsEngine } from '../../sdks/typescript/src/payments/engine.ts';
import { SandboxMethod, type SandboxBehavior } from '../../sdks/typescript/src/payments/sandbox.ts';
import { SpendBudget } from '../../sdks/typescript/src/payments/budget.ts';
import { OperationJournal } from '../../sdks/typescript/src/operations.ts';
import { ToolPolicy } from '../../sdks/typescript/src/policy.ts';
import { MemoryStore } from '../../sdks/typescript/src/state.ts';
import type { PaymentReceipt } from '../../sdks/typescript/src/payments/contracts.ts';
import type { Principal } from '../../sdks/typescript/src/types.ts';

// Smart chat: on when the server has a SubQ key. The key stays in the
// server's environment - it is never sent to the browser.
const subqKey = process.env.SUBQ_API_KEY?.trim();
const subqSidecar = process.env.SUBQ_SIDECAR_URL?.trim();
const subqModel = process.env.SUBQ_MODEL?.trim() || 'subq-savant-1.4';
if (subqKey) configureChat(subqInfer({ apiKey: subqKey, baseUrl: process.env.SUBQ_BASE_URL?.trim(), model: subqModel }));
else if (subqSidecar) configureChat(subqInfer({ apiKey: 'sidecar', baseUrl: `${subqSidecar.replace(/\/+$/, '')}/v1`, model: subqModel }));

const port = Number(process.env.PORT ?? 8789);
const origin = `http://localhost:${port}`;
const publicDir = new URL('./public/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const handleGateway = nodeHandler(gateway);
const shopDiscovery = { page: { markdownUrl: '/catalog.md' } };

// ── Checkout demo: the real payments engine behind an accessible page ──
// Scenarios select a distinctly named sandbox method so declined and
// unknown outcomes are deterministic. All of it is simulated: no money.
class NamedSandbox extends SandboxMethod {
  readonly name: string;
  constructor(name: string, behaviors: SandboxBehavior[] = []) {
    super({ behaviors });
    this.name = name;
  }
  capabilities() { return { ...super.capabilities(), name: this.name }; }
}

const USD = moneyFormat('USD', 2);
const checkoutProducts = {
  kettle: { title: 'Copper kettle', price: money(1299, USD) },
  mitt: { title: 'Oven mitt', price: money(1299, USD) },
};
const checkoutStore = new MemoryStore();
// The receipt book is one store per person, keyed by who paid: a receipt
// lookup can only ever see the receipts of the caller's own book.
const checkoutReceipts = new Map<string, PaymentReceipt>();
// The receipt book is a bounded convenience view over the durable operation
// journal: past the limit the oldest entry is forgotten first.
const receiptBookLimit = () => Math.max(1, Number(process.env.SHOWCASE_RECEIPT_LIMIT ?? '') || 500);
const receiptsFor = (owner: string) => ({
  save: async (receipt: PaymentReceipt & { principalId?: string }) => {
    const stored = { ...receipt, principalId: receipt.principalId ?? owner };
    checkoutReceipts.set(receipt.operationId, stored);
    while (checkoutReceipts.size > receiptBookLimit()) checkoutReceipts.delete(checkoutReceipts.keys().next().value as string);
  },
  // Only a receipt this person owns is returned; anyone else's is "missing".
  get: async (id: string) => {
    const receipt = checkoutReceipts.get(id);
    return receipt && receipt.principalId === owner ? receipt : undefined;
  },
});
const checkoutSandboxes = {
  ok: new NamedSandbox('sandbox-ok'),
  unknown: new NamedSandbox('sandbox-unknown', ['commit-then-drop']),
};
const checkoutHost = {
  // Reconcile looks the operation up on the default method (the first one),
  // so the unknown-outcome sandbox is first; every pay call names its method.
  methods: [checkoutSandboxes.unknown, checkoutSandboxes.ok],
  receipts: receiptsFor('storefront-visitor'),
};
const checkoutEngine = new PaymentsEngine({
  store: checkoutStore,
  journal: new OperationJournal({ store: checkoutStore }),
  policy: new ToolPolicy([{ effect: 'allow', tool: '*' }]),
  budget: new SpendBudget({ store: checkoutStore, limits: [{ currency: 'USD', decimals: 2, perWindow: 5000, windowSeconds: 3600 }] }),
  host: checkoutHost,
});
// A deliberately tight budget so the declined scenario is a real refusal,
// not a fake one: $5 per operation against $12.99 items.
const checkoutLimitedEngine = new PaymentsEngine({
  store: checkoutStore,
  journal: new OperationJournal({ store: checkoutStore }),
  policy: new ToolPolicy([{ effect: 'allow', tool: '*' }]),
  budget: new SpendBudget({ store: checkoutStore, limits: [{ currency: 'USD', decimals: 2, perOperation: 500, perWindow: 5000, windowSeconds: 3600 }] }),
  host: checkoutHost,
});
const checkoutPrincipal = { id: 'storefront-visitor', name: 'storefront-visitor', scopes: ['payments:read', 'payments:pay'], anonymous: false } as unknown as Principal;

async function handleCheckoutApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (url.pathname === '/api/checkout/preview' && req.method === 'GET') {
    const productId = url.searchParams.get('product') ?? 'kettle';
    const item = checkoutProducts[productId as keyof typeof checkoutProducts];
    if (!item) return sendJson(res, 404, { error: 'Unknown product' });
    const quantity = Math.max(1, Math.min(5, Number(url.searchParams.get('quantity') ?? 1)));
    // A quote is short-lived by policy: the page must re-review before paying.
    const ttl = Math.max(1, Math.min(300, Number(url.searchParams.get('ttl') ?? 60)));
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    return sendJson(res, 200, { product: productId, title: item.title, quantity, unit: item.price, total: money(item.price.minor * quantity, USD), revision: `${productId}:${quantity}`, expiresAt });
  }
  if (url.pathname === '/api/checkout/pay' && req.method === 'POST') {
    const body = await readJson(req);
    const productId = String(body.product ?? 'kettle');
    const item = checkoutProducts[productId as keyof typeof checkoutProducts];
    if (!item) return sendJson(res, 404, { error: 'Unknown product' });
    const quantity = Math.max(1, Math.min(5, Number(body.quantity ?? 1)));
    // The price the visitor consented to must still be the price on offer.
    if (String(body.expectedRevision ?? '') !== `${productId}:${quantity}`) {
      return sendJson(res, 409, { error: 'quote-changed', note: 'The order changed since you reviewed it. Review the new total before paying.' });
    }
    const expiresAt = Date.parse(String(body.expiresAt ?? ''));
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      return sendJson(res, 409, { error: 'quote-expired', note: 'This quote expired. Review the total again before paying.' });
    }
    const scenario = String(body.scenario ?? 'ok') as 'ok' | 'unknown' | 'declined' | 'expired';
    if (!['ok', 'unknown', 'declined', 'expired'].includes(scenario)) return sendJson(res, 400, { error: 'Unknown scenario' });
    const engine = scenario === 'declined' ? checkoutLimitedEngine : checkoutEngine;
    const outcome = await engine.pay({
      principal: checkoutPrincipal,
      action: 'checkout:pay',
      merchant: 'Mentor Kitchen Supply',
      items: [{ id: productId, quantity, unit: item.price }],
      total: money(item.price.minor * quantity, USD),
      idempotencyKey: String(body.idempotencyKey ?? randomUUID()),
      tool: 'checkout__pay',
      description: `${quantity} x ${item.title}`,
      method: scenario === 'unknown' ? 'sandbox-unknown' : 'sandbox-ok',
    });
    return sendJson(res, 200, outcome);
  }
  if (url.pathname === '/api/checkout/history' && req.method === 'GET') {
    // Only the visitor's own receipts - never another payer's.
    return sendJson(res, 200, { receipts: [...checkoutReceipts.values()].filter((r) => r.principalId === checkoutPrincipal.id) });
  }
  if (url.pathname.startsWith('/api/checkout/reconcile/') && req.method === 'POST') {
    const id = decodeURIComponent(url.pathname.slice('/api/checkout/reconcile/'.length));
    return sendJson(res, 200, await checkoutEngine.reconcile(id));
  }
  sendJson(res, 404, { error: 'Not found' });
}

// Paths the agent gateway owns. Everything else is the storefront app.
const AGENT_PATHS = ['/llms.txt', '/.well-known', '/mcp', '/a2a', '/webmcp.js', '/health', '/oauth'];

// ── Small HTTP helpers ──────────────────────────────────────────────

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

// Request/chat caps: the live demo is public, so every body is bounded.
const MAX_BODY = 16 * 1024;
const MAX_CHAT_TEXT = 2000;

// Per-visitor chat budget: the brain's own limit stays as a global backstop.
const CHAT_PER_MINUTE = 4;
const CHAT_DAILY = 300;
const chatBuckets = new Map<string, { count: number; resetAt: number }>();
let chatDay = { day: '', count: 0 };

function chatBudget(address: string): { ok: true } | { ok: false; retryAfter: number; scope: 'minute' | 'day' } {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  if (chatDay.day !== day) chatDay = { day, count: 0 };
  if (chatDay.count >= CHAT_DAILY) return { ok: false, retryAfter: 60, scope: 'day' };
  const current = chatBuckets.get(address);
  const bucket = !current || current.resetAt <= now ? { count: 0, resetAt: now + 60_000 } : current;
  bucket.count += 1;
  chatBuckets.delete(address);
  chatBuckets.set(address, bucket);
  // Bound the map: forget the oldest client first.
  while (chatBuckets.size > 1000) chatBuckets.delete(chatBuckets.keys().next().value as string);
  if (bucket.count > CHAT_PER_MINUTE) return { ok: false, retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)), scope: 'minute' };
  chatDay.count += 1;
  return { ok: true };
}

// Conversation ids are client-supplied keys into shared memory: accept only
// UUID-shaped ones, otherwise mint a fresh one (never a shared fallback).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function conversationId(value: unknown): string {
  return typeof value === 'string' && UUID_RE.test(value) ? value : randomUUID();
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request body too large.');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body.');
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.md': 'text/markdown; charset=utf-8',
};

async function sendStatic(res: ServerResponse, urlPath: string): Promise<boolean> {
  const clean = normalize(decodeURIComponent(urlPath)).replace(/^([/\\])+/, '');
  if (clean.includes('..')) return false;
  const file = join(publicDir, clean);
  try {
    const body = await readFile(file);
    res.statusCode = 200;
    res.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream');
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

// ── OAuth demo: run a real PKCE flow against our own gateway ────────
// The console shows each step; tokens are redacted on the way out.

const OPERATOR_KEY = 'shop-operator-key';

const redact = (value: string) => `${value.slice(0, 8)}...${value.slice(-4)} (${value.length} chars)`;

function base64url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function oauthDemo(): Promise<unknown> {
  const steps: { title: string; ok: boolean; detail: string }[] = [];
  const step = (title: string, ok: boolean, detail: string) => steps.push({ title, ok, detail });
  const verifier = base64url(createHash('sha256').update(String(Math.random())).digest());
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const redirectUri = `${origin}/oauth/callback`;

  // 1. Dynamic client registration (RFC 7591).
  const registered = await fetch(`${origin}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Showcase Console', redirect_uris: [redirectUri] }),
  });
  const client = await registered.json() as { client_id: string };
  step('Register client', registered.ok, `POST /oauth/register -> ${registered.status}, client_id ${redact(client.client_id)}`);

  // 2. Authorization request with PKCE S256, consented with the operator key.
  const authorizeUrl = new URL(`${origin}/oauth/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'catalog:read quotes:write',
    state: 'showcase',
  }).toString();
  const authorized = await fetch(authorizeUrl, { redirect: 'manual', headers: { 'x-api-key': OPERATOR_KEY } });
  const location = authorized.headers.get('location') ?? '';
  const code = new URL(location, origin).searchParams.get('code') ?? '';
  step('Authorize (PKCE)', authorized.status === 302 && Boolean(code), `GET /oauth/authorize with x-api-key -> ${authorized.status}, code ${code ? redact(code) : 'missing'}`);

  // 3. Exchange the code for tokens.
  const tokenBody = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: client.client_id, redirect_uri: redirectUri, code_verifier: verifier });
  const tokenResponse = await fetch(`${origin}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: tokenBody });
  const tokens = await tokenResponse.json() as { access_token?: string; refresh_token?: string; scope?: string; error?: string };
  step('Exchange code', tokenResponse.ok, `POST /oauth/token -> ${tokenResponse.status}, scope "${tokens.scope ?? tokens.error}", access ${tokens.access_token ? redact(tokens.access_token) : 'missing'}`);

  // 4. Use the access token on a scoped tool.
  const call = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'oauth-demo', method: 'tools/call', params: { name: 'create_quote', arguments: { items: [{ id: 'olive-oil', qty: 2 }] } } }),
  });
  const callBody = await call.json() as any;
  step('Use the token', call.ok && !callBody.error, `tools/call create_quote with the OAuth token -> ${callBody.result?.content?.[0]?.text ?? callBody.error?.message ?? 'no result'}`);

  // 5. Refresh, with rotation.
  const refresh = await fetch(`${origin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token ?? '', client_id: client.client_id }),
  });
  const rotated = await refresh.json() as { refresh_token?: string };
  step('Refresh (rotation)', refresh.ok, `POST /oauth/token grant_type=refresh_token -> ${refresh.status}, new refresh ${rotated.refresh_token ? redact(rotated.refresh_token) : 'missing'}`);

  // 6. The old refresh token is dead after rotation.
  const replay = await fetch(`${origin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token ?? '', client_id: client.client_id }),
  });
  const replayBody = await replay.json() as { error?: string };
  step('Replay old refresh', replay.status === 400, `reusing the rotated refresh token -> ${replay.status} ${replayBody.error ?? ''}`);

  return { steps };
}

// ── The app ────────────────────────────────────────────────────────

const server = createServer(handle);

/** The showcase app's HTTP handler (exported so tests can boot it on a random port). */
export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', origin);
  const path = url.pathname;

  // The static Pages demo calls this deployment cross-origin. The API is
  // public and carries no cookies, so a wildcard origin is safe - except on
  // /api/chat, which spends an inference budget: only the demo's own origins.
  if (path.startsWith('/api/')) {
    const reqOrigin = req.headers.origin;
    if (path === '/api/chat') {
      const allowed = [`https://bdbrown4.github.io`, `http://localhost:${port}`, `http://127.0.0.1:${port}`];
      if (reqOrigin && !allowed.includes(reqOrigin)) {
        sendJson(res, 403, { error: 'Origin not allowed.' });
        return;
      }
      if (reqOrigin) res.setHeader('access-control-allow-origin', reqOrigin);
      res.setHeader('vary', 'origin');
    } else {
      res.setHeader('access-control-allow-origin', '*');
    }
    res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, accept');
    // Chrome (Private Network Access) preflights when a public origin like the
    // Pages demo talks to a hostname that resolves to a private address (e.g.
    // the tailnet's 100.x IP): it needs this header back or the fetch fails.
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('access-control-allow-private-network', 'true');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
  }

  try {
    // Checkout demo API (the page itself is a static file).
    if (path.startsWith('/api/checkout/')) {
      await handleCheckoutApi(req, res, url);
      return;
    }

    // Agent surfaces: hand straight to the gateway.
    if (AGENT_PATHS.some((prefix) => path === prefix || path.startsWith(prefix + '/') || path.startsWith(prefix + '.'))) {
      await handleGateway(req, res);
      return;
    }

    // Storefront API.
    if (path === '/api/status' && req.method === 'GET') {
      const options = gateway.options;
      sendJson(res, 200, {
        site: options.site,
        basePath: options.basePath || '(root)',
        surfaces: options.surfaces,
        rateLimit: options.rateLimit ?? null,
        keys: (options.auth?.keys ?? []).map((k) => ({ name: k.name, scopes: k.scopes })),
        oauth: Boolean(gateway.oauth),
        tools: (options.mcp?.tools ?? []).map((t) => ({ name: t.name, description: t.description, scopes: t.scopes ?? [] })),
        resources: (options.mcp?.resources ?? []).map((r) => ({ uri: r.uri, name: r.name })),
        prompts: (options.mcp?.prompts ?? []).map((p) => ({ name: p.name, description: p.description })),
        skills: options.a2a?.skills ?? [],
        mcpSessions: gateway.mcpRuntime?.ids().length ?? 0,
        products: products.length,
        orders: orders.size,
      });
      return;
    }

    if (path === '/api/chat-status' && req.method === 'GET') {
      sendJson(res, 200, { smart: chatEnabled(), managed: true, model: subqModel, limit: chatLimit() });
      return;
    }

    // Streaming chat: SSE frames of {"token"} while the agent thinks, then
    // {"done": true, "text"}. The A2A endpoint stays the non-streaming path.
    if (path === '/api/chat' && req.method === 'POST') {
      let body: any;
      try {
        body = await readJson(req);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 400;
        sendJson(res, status, { error: err instanceof HttpError ? err.message : 'Invalid request body.' });
        return;
      }
      const text = String(body.text ?? '').trim();
      if (!text) {
        sendJson(res, 400, { error: 'text is required' });
        return;
      }
      if (text.length > MAX_CHAT_TEXT) {
        sendJson(res, 400, { error: `text is limited to ${MAX_CHAT_TEXT} characters.` });
        return;
      }
      const budget = chatBudget(req.socket.remoteAddress ?? 'unknown');
      if (!budget.ok) {
        res.setHeader('retry-after', String(budget.retryAfter));
        sendJson(res, 429, { error: budget.scope === 'day' ? 'The demo chat is done for today - come back tomorrow.' : 'Too many messages in a minute - try again in a moment.' });
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const frame = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      try {
        const reply = await streamChat(conversationId(body.contextId), text, (token) => frame({ token }));
        frame({ done: true, text: reply });
      } catch (err) {
        console.error('[showcase] chat stream failed:', err instanceof Error ? err.message : err);
        frame({ error: 'The chat failed - try again in a moment.' });
      }
      res.end();
      return;
    }

    if (path === '/api/chat-key') {
      sendJson(res, 409, { error: 'This server holds the key in its environment (SUBQ_API_KEY); the browser cannot change it.' });
      return;
    }

    if (path === '/api/products' && req.method === 'GET') {
      sendJson(res, 200, { products });
      return;
    }

    if (path === '/api/orders' && req.method === 'GET') {
      // Order lookup needs BOTH the order id and the checkout email, and the
      // response never echoes the email: one order, no PII, no enumeration.
      const id = url.searchParams.get('id')?.trim() ?? '';
      const email = url.searchParams.get('email')?.trim().toLowerCase() ?? '';
      if (!id || !email) {
        sendJson(res, 400, { error: 'Both the order id and the checkout email are required.' });
        return;
      }
      const order = [...orders.values()].find((o) => o.id.toLowerCase() === id.toLowerCase() && o.email.toLowerCase() === email);
      if (!order) {
        sendJson(res, 404, { error: 'No order matches that id and email.' });
        return;
      }
      const { email: _omit, ...publicOrder } = order;
      sendJson(res, 200, { order: publicOrder });
      return;
    }

    if (path === '/api/orders' && req.method === 'POST') {
      let body: any;
      try {
        body = await readJson(req);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 400;
        sendJson(res, status, { error: err instanceof HttpError ? err.message : 'Invalid request body.' });
        return;
      }
      const email = String(body.email ?? '').trim();
      const items = Array.isArray(body.items) ? body.items : [];
      if (!email.includes('@')) return sendJson(res, 400, { error: 'A valid email is required.' });
      if (!items.length) return sendJson(res, 400, { error: 'The cart is empty.' });
      const result = placeOrder(email, items);
      if ('error' in result) return sendJson(res, 409, result);
      sendJson(res, 201, { order: result });
      return;
    }

    if (path === '/api/audit' && req.method === 'GET') {
      sendJson(res, 200, { events: auditEvents.slice(-100) });
      return;
    }

    if (path === '/api/audit/stream' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      const unsubscribe = subscribeAudit((event) => res.write(`data: ${JSON.stringify(event)}\n\n`));
      const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
      req.on('close', () => {
        clearInterval(keepAlive);
        unsubscribe();
      });
      return;
    }

    if (path === '/api/tasks' && req.method === 'GET') {
      const id = url.searchParams.get('id') ?? '';
      const task = await taskStore.get(id);
      sendJson(res, task ? 200 : 404, task ?? { error: `No task ${id}.` });
      return;
    }

    if (path === '/api/oauth-demo' && req.method === 'POST') {
      sendJson(res, 200, await oauthDemo());
      return;
    }

    // Pages and assets.
    if (path === '/' || path === '/index.html' || path === shopDiscovery.page.markdownUrl) {
      const { link, vary } = agentDiscoveryHeaders(gateway, shopDiscovery);
      if (link) res.setHeader('Link', link);
      if (vary) res.setHeader('Vary', vary);
      if (path === shopDiscovery.page.markdownUrl || prefersMarkdown(req.headers.accept)) {
        const text = catalogMarkdown(products, { mcp: origin + '/mcp' });
        markdownHeaders(text, { tokens: true }).forEach((value, key) => res.setHeader(key, value));
        res.end(text);
      } else {
        const template = await readFile(join(publicDir, 'index.html'), 'utf8');
        res.setHeader('Content-Type', MIME['.html']);
        res.end(renderShop(template, products, origin + '/', agentHeadTags(gateway, shopDiscovery)));
      }
      return;
    }
    const page = path === '/console' || path === '/console/' ? 'console.html' : path === '/checkout' || path === '/checkout/' ? 'checkout.html' : path.slice(1);
    if (await sendStatic(res, page)) return;

    res.statusCode = 404;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.end('Not found');
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: err.message });
      return;
    }
    // Internal detail stays in the log; the client gets a fixed message.
    console.error('[showcase] request failed:', err instanceof Error ? err.message : err);
    sendJson(res, 500, { error: 'Something went wrong - try again.' });
  }
}

// Tests import the handler; only a direct run starts listening.
if (import.meta.main) {

server.listen(port, () => {
  console.log(`Mentor Kitchen Supply + agent gateway on ${origin}`);
  console.log(`  storefront  ${origin}/`);
  console.log(`  console     ${origin}/console`);
  console.log(`  agent       /llms.txt  /.well-known/ai-catalog.json  /mcp  /a2a  /webmcp.js`);
  console.log(`  chat        ${subqKey || subqSidecar ? `smart replies via ${subqSidecar && !subqKey ? `sidecar ${subqSidecar}` : subqModel}` : 'keyword mode (set SUBQ_API_KEY for smart replies)'}`);
});
}
