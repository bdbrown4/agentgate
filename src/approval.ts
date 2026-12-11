// ── Approvals ────────────────────────────────────────────────────────
//
// A gateway-owned gate for tools that must not run until a human says so.
// An approval is bound to one principal, one tool and a hash of the exact
// arguments, and is handed out at most once (StateStore.take is atomic).
// Humans decide on the approval page; onRequest is how a bot or email
// gets the link to them.

import { createHash, randomBytes } from 'node:crypto';
import { json, notFound, type ApprovalRequest, type Principal } from './types.ts';
import type { AgentGateway } from './gateway.ts';
import type { StateStore } from './state.ts';

export interface ApprovalRecord {
  id: string;
  status: 'pending' | 'granted' | 'denied';
  principalId: string;
  principalName: string;
  tool: string;
  argsHash: string;
  args: unknown;
  createdAt: number;
  expiresAt: number;
}

export type ApprovalOutcome =
  | { kind: 'approved' }
  | { kind: 'denied'; id: string }
  | { kind: 'pending'; id: string; url: string };

/** JSON with sorted keys, so equal arguments always serialize identically. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`;
}

export function hashArguments(args: unknown): string {
  return createHash('sha256').update(stableStringify(args)).digest('hex');
}

const approvalKey = (id: string) => `approval:${id}`;
const matchKey = (principalId: string, tool: string, argsHash: string) =>
  `approval-match:${principalId}:${tool}:${argsHash}`;

export class ApprovalGate {
  private readonly store: StateStore;
  private readonly ttlMs: number;
  /** Absolute URL of an approval's page (the id is the only input). */
  readonly url: (id: string) => string;
  private readonly onRequest?: (request: ApprovalRequest) => void;
  private readonly require?: string[] | ((tool: string, principal: Principal) => boolean);

  constructor(options: {
    store: StateStore;
    /** How long an approval lives, in ms. Default 5 minutes. */
    ttlMs?: number;
    /** Absolute URL of the approval page for an id. */
    url: (id: string) => string;
    /** Called when a new approval is needed - deliver `request.url` to a human. */
    onRequest?: (request: ApprovalRequest) => void;
    /** Tools that need approval: names, ['*'], or a matcher. */
    require?: string[] | ((tool: string, principal: Principal) => boolean);
  }) {
    this.store = options.store;
    this.ttlMs = options.ttlMs ?? 300_000;
    this.url = options.url;
    this.onRequest = options.onRequest;
    this.require = options.require;
  }

  /** Whether this tool call needs an approval at all. */
  isRequired(tool: string, principal: Principal): boolean {
    const require = this.require;
    if (!require) return false;
    if (typeof require === 'function') return require(tool, principal);
    return require.includes('*') || require.includes(tool);
  }

  /**
   * Decide whether a call may run: consume a granted approval for exactly
   * this principal + tool + arguments (single use), report a denial, or
   * create (or reuse) a pending approval and return its link.
   */
  async check(principal: Principal, tool: string, args: unknown): Promise<ApprovalOutcome> {
    const argsHash = hashArguments(args);
    const match = matchKey(principal.id, tool, argsHash);
    const ttlSeconds = this.ttlMs / 1000;

    const knownId = await this.store.get<string>(match);
    if (knownId) {
      const record = await this.store.get<ApprovalRecord>(approvalKey(knownId));
      if (record?.status === 'pending') return { kind: 'pending', id: knownId, url: this.url(knownId) };
      if (record?.status === 'granted') {
        // take() is atomic: of two concurrent calls, exactly one gets it.
        const claimed = await this.store.take<ApprovalRecord>(approvalKey(knownId));
        if (claimed?.status === 'granted') {
          await this.store.delete(match);
          return { kind: 'approved' };
        }
        // Lost the race - fall through and ask for a fresh approval.
      } else if (record?.status === 'denied') {
        await this.store.delete(match);
        return { kind: 'denied', id: knownId };
      } else {
        await this.store.delete(match);
      }
    }

    const id = randomBytes(18).toString('base64url');
    const now = Date.now();
    const record: ApprovalRecord = {
      id,
      status: 'pending',
      principalId: principal.id,
      principalName: principal.name,
      tool,
      argsHash,
      args,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    await this.store.set(approvalKey(id), record, ttlSeconds);
    await this.store.set(match, id, ttlSeconds);
    const request: ApprovalRequest = { id, url: this.url(id), tool, principal, arguments: args, expiresAt: record.expiresAt };
    try {
      this.onRequest?.(request);
    } catch {
      /* a faulty notifier never breaks the call */
    }
    return { kind: 'pending', id, url: request.url };
  }

  /** Read one approval (the page shows this). */
  get(id: string): Promise<ApprovalRecord | undefined> {
    return this.store.get<ApprovalRecord>(approvalKey(id));
  }

  /** Record a human decision. Only a pending approval can be decided, and only once. */
  async decide(id: string, decision: 'approve' | 'deny'): Promise<ApprovalRecord | undefined> {
    const record = await this.store.get<ApprovalRecord>(approvalKey(id));
    if (!record || record.status !== 'pending') return undefined;
    const remainingMs = Math.max(0, record.expiresAt - Date.now());
    const updated: ApprovalRecord = { ...record, status: decision === 'approve' ? 'granted' : 'denied' };
    await this.store.set(approvalKey(id), updated, remainingMs / 1000);
    return updated;
  }
}

// ── The approval page ────────────────────────────────────────────────

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

export function approvalPage(record: ApprovalRecord): string {
  const pending = record.status === 'pending';
  const evidence = escapeHtml(JSON.stringify(record.args, null, 2) ?? String(record.args));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approval ${escapeHtml(record.status)}: ${escapeHtml(record.tool)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#111}
code{background:#f3f3f3;padding:.15rem .35rem;border-radius:4px}
pre{background:#f6f8fa;padding:1rem;border-radius:8px;overflow:auto}
.row{display:flex;gap:.75rem;margin-top:1.5rem}
button{font-size:1rem;padding:.6rem 1.4rem;border-radius:8px;border:1px solid #ccc;cursor:pointer}
.approve{background:#1a7f37;color:#fff;border-color:#1a7f37}
.deny{background:#fff;color:#b42318;border-color:#b42318}
.muted{color:#666}
</style>
</head>
<body>
<h1>Approval ${escapeHtml(record.status)}</h1>
<p><strong>${escapeHtml(record.tool)}</strong> wants to run as <code>${escapeHtml(record.principalName)}</code>.</p>
<p class="muted">Arguments</p>
<pre>${evidence}</pre>
${pending
    ? `<form method="post">
<div class="row">
<button class="approve" name="decision" value="approve">Approve</button>
<button class="deny" name="decision" value="deny">Deny</button>
</div>
</form>
<p class="muted">Expires ${escapeHtml(new Date(record.expiresAt).toISOString())}</p>`
    : '<p>This request has been decided. You can close this page.</p>'}
</body>
</html>`;
}

const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });

/** Serve GET/POST on `<base>/<id>`: the page a human opens from the approval link. */
export function mountApprovals(gateway: AgentGateway, gate: ApprovalGate, base = '/approvals'): void {
  const prefix = gateway.path(base);
  const idFrom = (req: Request) => new URL(req.url).pathname.replace(/\/+$/, '').slice(prefix.length + 1);
  gateway.route('GET', `${prefix}/*`, async (req) => {
    const record = await gate.get(idFrom(req));
    return record ? html(approvalPage(record)) : notFound();
  });
  gateway.route('POST', `${prefix}/*`, async (req) => {
    const id = idFrom(req);
    const form = new URLSearchParams(await req.text());
    const decision = form.get('decision');
    if (decision !== 'approve' && decision !== 'deny') return json({ error: 'invalid_decision' }, 400);
    const updated = await gate.decide(id, decision);
    if (!updated) {
      const existing = await gate.get(id);
      return existing ? html(approvalPage(existing), 409) : notFound();
    }
    return html(approvalPage(updated));
  });
}
