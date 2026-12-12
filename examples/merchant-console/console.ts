/**
 * The accessible merchant console: every page a participant needs, no API
 * keys, no code, no terminal.
 *
 *   sign in -> connect an assistant -> consent -> grant read-only access
 *   -> assistant previews an action -> approve once / decline -> receipt
 *   -> revoke -> delete history
 *
 * The console talks to the real gateway over its own MCP endpoint, as the
 * assistant's connection, so every permission check is the server's.
 */
import { randomUUID } from 'node:crypto';

import { createConsoleGateway, GRANTABLE, type Connection, type ConsoleGateway } from './gateway.ts';
import { merchantUsers } from './data.ts';

export type ConsoleApp = {
  console: ConsoleGateway;
  /** Handle an HTTP request that is not a gateway route. */
  handle: (request: Request) => Promise<Response>;
};

const h = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const html = (body: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Merchant console - Mentor Kitchen Supply</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 1.125rem/1.6 system-ui, sans-serif; margin: 0; color: #101418; background: #fff; }
  a { color: #0b4f9b; }
  a:focus-visible, button:focus-visible, input:focus-visible, select:focus-visible { outline: 3px solid #b45309; outline-offset: 2px; }
  header { border-bottom: 2px solid #101418; padding: 1rem; }
  nav ul { list-style: none; display: flex; gap: 1.5rem; padding: 0; margin: 0; flex-wrap: wrap; }
  main { max-width: 46rem; margin: 0 auto; padding: 1rem; }
  h1 { font-size: 2rem; line-height: 1.2; }
  .card { border: 2px solid #101418; border-radius: 8px; padding: 1rem 1.25rem; margin: 1rem 0; }
  .muted { color: #4b5563; }
  button, .button { font: inherit; padding: .6rem 1.1rem; min-height: 44px; border: 2px solid #101418; border-radius: 8px; background: #101418; color: #fff; cursor: pointer; text-decoration: none; display: inline-block; }
  .secondary { background: #fff; color: #101418; }
  .danger { background: #8a1c1c; }
  form.inline { display: inline; }
  fieldset { border: 2px solid #101418; border-radius: 8px; margin: 1rem 0; }
  legend { font-weight: 700; padding: 0 .4rem; }
  label { display: block; margin: .5rem 0; }
  input[type=text], input[type=date], input[type=number], select { font: inherit; padding: .45rem; border: 2px solid #101418; border-radius: 6px; width: 100%; max-width: 24rem; }
  .skip { position: absolute; left: -999px; }
  .skip:focus { left: 1rem; top: 1rem; background: #fff; padding: .5rem; z-index: 10; }
  .flash { border-left: 6px solid #0b4f9b; padding: .5rem 1rem; background: #eef4ff; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; border-bottom: 1px solid #6b7280; padding: .4rem; }
  @media (prefers-reduced-motion: no-preference) { .button, button { transition: filter .15s; } }
  button:hover { filter: brightness(1.15); }
</style>
</head>
<body>
<a class="skip" href="#main">Skip to main content</a>
<header>
  <nav aria-label="Main">
    <ul>
      <li><a href="/console">Console</a></li>
      <li><a href="/console#connections">Assistants</a></li>
      <li><a href="/console#history">History</a></li>
    </ul>
  </nav>
</header>
<main id="main">
${body}
</main>
</body>
</html>`;

/** Minimal MCP client acting as one assistant connection. */
class AssistantClient {
  sessionId?: string;
  private nextId = 1;
  private readonly origin: string;
  private readonly token: string;

  constructor(origin: string, token: string) {
    this.origin = origin;
    this.token = token;
  }

  private async send(method: string, params: unknown): Promise<any> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    const response = await fetch(`${this.origin}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
    });
    const header = response.headers.get('mcp-session-id');
    if (header) this.sessionId = header;
    const text = await response.text();
    if (!response.ok) return { error: `http ${response.status}: ${text.slice(0, 200)}` };
    if (text.includes('data:')) {
      const data = text.split('\n').filter((l) => l.startsWith('data:')).at(-1)!;
      return JSON.parse(data.slice(5).trim());
    }
    return text ? JSON.parse(text) : {};
  }

  async initialize() {
    if (this.sessionId) return;
    await this.send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'merchant-console-assistant', version: '1.0.0' },
    });
  }

  async call(tool: string, args: Record<string, unknown>) {
    await this.initialize();
    const reply = await this.send('tools/call', { name: tool, arguments: args });
    if (reply.error) return { error: reply.error.message ?? String(reply.error) };
    return reply.result ?? {};
  }
}

export const createConsoleApp = (options: { origin?: string } = {}): ConsoleApp => {
  const console = createConsoleGateway();
  const { gateway, state } = console;
  const origin = options.origin ?? 'http://127.0.0.1:3400';
  const clients = new Map<string, AssistantClient>();
  const client = (connection: Connection) => {
    const existing = clients.get(connection.id);
    if (existing) return existing;
    const created = new AssistantClient(origin, connection.token);
    clients.set(connection.id, created);
    return created;
  };

  type Session = { userId: string; flash?: string };
  const sessions = new Map<string, Session>();

  const userOf = (request: Request): Session | undefined => {
    const cookie = request.headers.get('cookie') ?? '';
    const match = /mc_session=([^;]+)/.exec(cookie);
    return match ? sessions.get(match[1]) : undefined;
  };

  const redirect = (location: string, flash?: string, session?: Session): Response => {
    if (session && flash) session.flash = flash;
    return new Response(null, { status: 303, headers: { location } });
  };

  const page = (session: Session | undefined, body: string, flash?: string): Response => {
    const message = flash ?? session?.flash;
    if (session) session.flash = undefined;
    const banner = message ? `<p class="flash" role="status">${h(message)}</p>` : '';
    return new Response(html(banner + body), { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };

  const signIn = (name: string): Response => {
    const user = merchantUsers.find((u) => u.id === name);
    if (!user) return new Response('Unknown account', { status: 400 });
    const id = randomUUID();
    sessions.set(id, { userId: user.id });
    return new Response(null, {
      status: 303,
      headers: { location: '/console', 'set-cookie': `mc_session=${id}; HttpOnly; SameSite=Strict; Path=/` },
    });
  };

  const home = (): Response =>
    page(
      undefined,
      `<h1>Mentor Kitchen Supply</h1>
<p class="muted">Sign in to connect an assistant to your shop.</p>
${merchantUsers
  .map(
    (u) => `<form method="post" action="/signin">
  <fieldset><legend>${h(u.name)} - ${h(u.role)}</legend>
  <input type="hidden" name="as" value="${h(u.id)}">
  <button type="submit">Continue as ${h(u.name)}</button>
  </fieldset>
</form>`,
  )
  .join('\n')}`,
    );

  const dashboard = (session: Session): Response => {
    const connections = [...state.connections.values()];
    const rows = connections
      .map(
        (c) => `<tr>
  <td>${h(c.assistantName)}</td>
  <td>${h(c.scopes.join(', ') || 'none')}</td>
  <td>${h(c.status)}</td>
  <td><a href="/console/assistant?connection=${h(c.id)}">Open assistant</a></td>
  <td>${c.status === 'active'
    ? `<form method="post" action="/console/revoke" class="inline"><input type="hidden" name="connection" value="${h(c.id)}"><button class="danger" type="submit">Revoke access</button></form>`
    : '<span class="muted">revoked</span>'}</td>
</tr>`,
      )
      .join('\n');
    const history = state.history
      .filter((entry) => entry.connectionId === '' || connections.some((c) => c.id === entry.connectionId))
      .map((entry) => `<li>${h(entry.at)} - ${h(entry.text)}</li>`)
      .join('\n');
    return page(
      session,
      `<h1>Your console</h1>
<p>Signed in as ${h(merchantUsers.find((u) => u.id === session.userId)?.name)}.</p>
<section aria-labelledby="connect">
<h2 id="connect">Connect an assistant</h2>
<form method="post" action="/console/connect">
  <fieldset>
    <legend>Assistant</legend>
    <label for="assistant">Assistant name</label>
    <input id="assistant" name="assistant" type="text" value="SubQ Savant" required>
    <p class="muted">You will see exactly what it can read before you grant anything.</p>
    <button type="submit">Connect</button>
  </fieldset>
</form>
</section>
<section aria-labelledby="connections">
<h2 id="connections">Connected assistants</h2>
${connections.length ? `<table><thead><tr><th>Assistant</th><th>Can read</th><th>Status</th><th>Assistant</th><th>Access</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="muted">None yet.</p>'}
</section>
<section aria-labelledby="history">
<h2 id="history">History</h2>
${history ? `<ul>${history}</ul>` : '<p class="muted">Nothing recorded.</p>'}
<p class="muted">You can delete this conversation history at any time. Approval records stay in the gateway's audit trail for 24 hours by default (they record who approved what), and the order receipt below stays with your shop records. Revoking a connection keeps its past receipts.</p>
<form method="post" action="/console/history/delete"><button class="secondary" type="submit">Delete history</button></form>
</section>`,
    );
  };

  const consentPage = (session: Session, connection: Connection): Response =>
    page(
      session,
      `<h1>Allow ${h(connection.assistantName)} to read your shop?</h1>
<div class="card">
<p><strong>Who is asking:</strong> ${h(connection.assistantName)}, connected by you.</p>
<p><strong>What it can read:</strong> your product catalog, consultation calendar and quote previews. It <em>cannot</em> place an order.</p>
<p><strong>What it cannot do:</strong> submit a quote, see other customers, or keep access after you revoke it.</p>
<p><strong>What happens next:</strong> if it wants to submit a quote, you see the exact quote and approve or decline it once. Nothing is ordered without you.</p>
<p><strong>You can change this at any time</strong> by revoking access - it stops on the next request.</p>
</div>
<form method="post" action="/console/grant">
  <input type="hidden" name="connection" value="${h(connection.id)}">
  <fieldset>
    <legend>Permissions to grant</legend>
    ${GRANTABLE.map(
      (scope) =>
        `<div><input id="scope-${h(scope)}" type="checkbox" name="scope" value="${h(scope)}" checked> <label for="scope-${h(scope)}">${h(scope)}</label></div>`,
    ).join('\n')}
    <p class="muted">Submitting a quote always needs your approval, even with these permissions.</p>
  </fieldset>
  <button type="submit">Grant read-only access</button>
  <a class="button secondary" href="/console">Cancel</a>
</form>`,
    );

  const assistantPage = (session: Session, connection: Connection, opened: string): Response =>
    page(
      session,
      `<h1>${h(connection.assistantName)}</h1>
<p class="muted">Connection ${h(connection.id)} - ${h(connection.status)} - can read: ${h(connection.scopes.join(', ') || 'nothing')}.</p>
${opened ? `<section aria-labelledby="reply"><h2 id="reply">Assistant reply</h2><pre class="card" role="status">${h(opened)}</pre></section>` : ''}
<section aria-labelledby="ask">
<h2 id="ask">Ask it to do something</h2>
<form method="post" action="/console/assistant/run">
  <input type="hidden" name="connection" value="${h(connection.id)}">
  <fieldset>
    <legend>Search the catalog</legend>
    <label for="query">What to look for</label>
    <input id="query" name="query" type="text" value="kettle">
    <button type="submit" name="action" value="search">Search</button>
  </fieldset>
</form>
<form method="post" action="/console/assistant/run">
  <input type="hidden" name="connection" value="${h(connection.id)}">
  <fieldset>
    <legend>Check consultation times</legend>
    <label for="date">Date</label>
    <input id="date" name="date" type="date" value="2026-12-15">
    <button type="submit" name="action" value="calendar">Check</button>
  </fieldset>
</form>
<form method="post" action="/console/assistant/run">
  <input type="hidden" name="connection" value="${h(connection.id)}">
  <fieldset>
    <legend>Preview a quote</legend>
    <label for="product">Product</label>
    <select id="product" name="productId">
      <option value="kettle-01">Stainless kettle</option>
      <option value="pan-12">12-inch skillet</option>
      <option value="board-maple">Maple cutting board</option>
    </select>
    <label for="quantity">Quantity</label>
    <input id="quantity" name="quantity" type="number" min="1" max="6" value="2">
    <button type="submit" name="action" value="preview">Preview</button>
    <button type="submit" name="action" value="submit">Submit for my approval</button>
  </fieldset>
</form>
</section>
${[...(state.pending.get(connection.id) ?? [])]
  .map((id) => `<p><a href="/console/decide?approval=${h(id)}">There is a quote waiting for your decision.</a></p>`)
  .join('')}
<p><a href="/console">Back to the console</a></p>`,
    );

  const decisionPage = async (session: Session, approvalId: string): Promise<Response> => {
    const record = await gateway.approvals?.get(approvalId);
    if (!record || record.status !== 'pending') {
      const why = record ? `That request is already ${h(record.status)}.` : 'That request expired or does not exist.';
      return page(session, `<h1>Nothing to decide</h1><p>${why}</p><p><a href="/console">Back to the console</a></p>`);
    }
    const terms = record.terms ? `<p><strong>Terms:</strong> ${h(record.terms)}</p>` : '';
    return page(
      session,
      `<h1>Approve this quote?</h1>
<div class="card">
<p><strong>Assistant:</strong> ${h(record.principalName)}</p>
<p><strong>Action:</strong> ${h(record.tool)}</p>
<p><strong>Details:</strong> ${h(JSON.stringify(record.args))}</p>
${terms}
<p><strong>If you approve:</strong> an order is placed for this one request. If you decline, nothing happens.</p>
</div>
<form method="post" action="/console/decide">
  <input type="hidden" name="approval" value="${h(approvalId)}">
  <button type="submit" name="decision" value="approve">Approve once</button>
  <button type="submit" name="decision" value="deny" class="secondary">Decline</button>
</form>`,
    );
  };

  const runAssistantAction = async (session: Session, form: URLSearchParams): Promise<Response> => {
    const connection = state.connections.get(form.get('connection') ?? '');
    if (!connection || connection.status !== 'active') {
      return redirect('/console', 'That connection is no longer active.', session);
    }
    const action = form.get('action');
    const assistant = client(connection);
    let reply: any;
    if (action === 'search') {
      reply = await assistant.call('catalog_search', { query: form.get('query') ?? '' });
      console.recordHistory(connection.id, `catalog_search "${form.get('query') ?? ''}"`);
    } else if (action === 'calendar') {
      reply = await assistant.call('calendar_availability', { date: form.get('date') ?? '' });
      console.recordHistory(connection.id, `calendar_availability ${form.get('date') ?? ''}`);
    } else if (action === 'preview') {
      reply = await assistant.call('quote_preview', { productId: form.get('productId'), quantity: Number(form.get('quantity')) });
      console.recordHistory(connection.id, `quote_preview ${form.get('productId')} x${form.get('quantity')}`);
    } else {
      reply = await assistant.call('quote_submit', { productId: form.get('productId'), quantity: Number(form.get('quantity')) });
      console.recordHistory(connection.id, `quote_submit ${form.get('productId')} x${form.get('quantity')}`);
      const approval = reply.structuredContent?.approval;
      if (approval?.id) {
        console.notePending(connection.id, approval.id);
        return redirect(`/console/assistant?connection=${connection.id}`, 'The assistant is waiting for your decision on a quote.', session);
      }
    }
    const text = reply.error
      ? `Error: ${reply.error}`
      : (reply.content ?? []).map((c: { text?: string }) => c.text ?? '').join('\n');
    return redirect(`/console/assistant?connection=${connection.id}&reply=${encodeURIComponent(text || 'done')}`, undefined, session);
  };

  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    const session = userOf(request);
    const form = request.method === 'POST' ? new URLSearchParams(await request.text()) : new URLSearchParams();

    if (request.method === 'GET' && (path === '/' || path === '/signin')) return home();
    if (request.method === 'POST' && path === '/signin') return signIn(form.get('as') ?? '');
    if (!session) return new Response(null, { status: 303, headers: { location: '/' } });

    if (request.method === 'GET' && path === '/console') return dashboard(session);

    if (request.method === 'POST' && path === '/console/connect') {
      const connection = console.connect(form.get('assistant')?.trim() || 'Assistant', []);
      return redirect(`/console/consent?connection=${connection.id}`, undefined, session);
    }

    if (request.method === 'GET' && path === '/console/consent') {
      const connection = state.connections.get(url.searchParams.get('connection') ?? '');
      if (!connection) return redirect('/console', 'Connection not found.', session);
      return consentPage(session, connection);
    }

    if (request.method === 'POST' && path === '/console/grant') {
      const connection = state.connections.get(form.get('connection') ?? '');
      if (!connection) return redirect('/console', 'Connection not found.', session);
      const granted = form.getAll('scope').filter((s) => (GRANTABLE as readonly string[]).includes(s));
      connection.scopes = granted;
      return redirect('/console', `Granted ${granted.join(', ') || 'no permissions'} to ${connection.assistantName}.`, session);
    }

    if (request.method === 'GET' && path === '/console/assistant') {
      const connection = state.connections.get(url.searchParams.get('connection') ?? '');
      if (!connection) return redirect('/console', 'Connection not found.', session);
      return assistantPage(session, connection, url.searchParams.get('reply') ?? '');
    }

    if (request.method === 'POST' && path === '/console/assistant/run') return runAssistantAction(session, form);

    if (request.method === 'GET' && path === '/console/decide') return decisionPage(session, url.searchParams.get('approval') ?? '');

    if (request.method === 'POST' && path === '/console/decide') {
      const approvalId = form.get('approval') ?? '';
      const decision = form.get('decision') === 'approve' ? 'approve' : 'deny';
      const record = await gateway.approvals?.get(approvalId);
      const connection = record ? state.connections.get(record.principalId) : undefined;
      const decided = await gateway.approvals?.decide(approvalId, decision, console.decidedBy(connection?.id ?? ''));
      if (connection) state.pending.get(connection.id)?.delete(approvalId);
      return redirect(
        connection ? `/console/assistant?connection=${connection.id}` : '/console',
        decided ? (decision === 'approve' ? 'Approved once. The assistant can retry the quote now.' : 'Declined. Nothing was ordered.') : 'That request was no longer pending.',
        session,
      );
    }

    if (request.method === 'GET' && path === '/console/receipt') {
      const order = state.orders.get(url.searchParams.get('order') ?? '');
      if (!order) return redirect('/console', 'No such receipt.', session);
      return page(
        session,
        `<h1>Receipt</h1><div class="card"><p>Order ${h(order.id)}</p><p>${h(order.quantity)} item(s), total $${h(order.total)}.</p><p>Placed ${h(order.createdAt)}.</p></div><p><a href="/console">Back to the console</a></p>`,
      );
    }

    if (request.method === 'POST' && path === '/console/revoke') {
      const connectionId = form.get('connection') ?? '';
      const connection = state.connections.get(connectionId);
      await console.revoke(connectionId);
      clients.delete(connectionId);
      return redirect('/console', connection ? `Access for ${connection.assistantName} is revoked. Its next request is rejected.` : 'Connection not found.', session);
    }

    if (request.method === 'POST' && path === '/console/history/delete') {
      console.deleteHistory();
      return redirect('/console', 'History deleted.', session);
    }

    return new Response('Not found', { status: 404 });
  };

  return { console, handle };
};
