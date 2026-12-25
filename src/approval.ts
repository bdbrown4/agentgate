// ── Approvals ────────────────────────────────────────────────────────
//
// A gateway-owned gate for tools that must not run until a human says so.
// An approval is bound to one principal, one tool and a hash of the exact
// arguments, and is handed out at most once (StateStore.take is atomic).
// Humans decide on the approval page; onRequest is how a bot or email
// gets the link to them.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  json,
  notFound,
  type ApprovalRequest,
  type Approver,
  type AuditEvent,
  type Principal,
} from './types.ts';
import type { AgentGateway } from './gateway.ts';
import type { StateStore } from './state.ts';

export interface ApprovalRecord {
  id: string;
  status: 'pending' | 'granted' | 'denied' | 'superseded' | 'revoked';
  principalId: string;
  principalName: string;
  /** Tenant of the requester, when the principal has one. */
  tenant?: string;
  tool: string;
  argsHash: string;
  args: unknown;
  /** Immutable revision of the object the arguments refer to (e.g. a quote). */
  revision?: string;
  /** Plain-language material terms shown before a decision. */
  terms?: string;
  createdAt: number;
  expiresAt: number;
  approverId?: string;
  approverName?: string;
  approverTenant?: string;
  decidedAt?: number;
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
const pendingKey = (principalId: string) => `approval-pending:${principalId}`;

export class ApprovalGate {
  private readonly store: StateStore;
  private readonly ttlMs: number;
  /** Absolute URL of an approval's page (the id is the only input). */
  readonly url: (id: string) => string;
  private readonly onRequest?: (request: ApprovalRequest) => void;
  private readonly require?: string[] | ((tool: string, principal: Principal) => boolean);
  private readonly describe?: (tool: string, args: unknown) => string;
  private readonly onEvent?: (event: Omit<AuditEvent, 'ts'> & { ts?: string }) => void;
  /** Most pending approvals one principal may have open at once. Default 10. */
  private readonly pendingLimit: number;

  constructor(options: {
    store: StateStore;
    /** How long an approval lives, in ms. Default 5 minutes. */
    ttlMs?: number;
    /** Most pending approvals one principal may have open at once. Default 10. */
    pendingLimit?: number;
    /** Absolute URL of the approval page for an id. */
    url: (id: string) => string;
    /** Called when a new approval is needed - deliver `request.url` to a human. */
    onRequest?: (request: ApprovalRequest) => void;
    /** Tools that need approval: names, ['*'], or a matcher. */
    require?: string[] | ((tool: string, principal: Principal) => boolean);
    /** Plain-language summary of the material terms. */
    describe?: (tool: string, args: unknown) => string;
    /** Audit sink - receives safe identifiers only, never arguments or URLs. */
    onEvent?: (event: Omit<AuditEvent, 'ts'> & { ts?: string }) => void;
  }) {
    this.store = options.store;
    this.ttlMs = options.ttlMs ?? 300_000;
    this.url = options.url;
    this.onRequest = options.onRequest;
    this.require = options.require;
    this.describe = options.describe;
    this.onEvent = options.onEvent;
    this.pendingLimit = options.pendingLimit ?? 10;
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
   *
   * `options.revision` is the immutable revision of the object the arguments
   * refer to (e.g. a quote version). A granted approval for a different
   * revision is stale: it authorizes nothing and a fresh one is required.
   *
   * `options.independent` demands that the grant came from an identified
   * human other than the requester (payments always set it): an anonymous
   * or self-issued grant authorizes nothing and a fresh approval is required.
   */
  async check(
    principal: Principal,
    tool: string,
    args: unknown,
    options: { clientId?: string; revision?: string; independent?: boolean } = {},
  ): Promise<ApprovalOutcome> {
    const argsHash = hashArguments(args);
    const match = matchKey(principal.id, tool, argsHash);
    const ttlSeconds = this.ttlMs / 1000;

    for (let attempt = 0; attempt < 12; attempt++) {
      const knownId = await this.store.get<string>(match);
      if (knownId) {
        const row = await this.get(knownId);
        if (row) {
          if (row.principalId !== principal.id || row.tool !== tool || row.argsHash !== argsHash) {
            throw new Error('Approval binding mismatch');
          }
          const binding = approvalKey(knownId);
          if (row.revision !== options.revision || row.tenant !== principal.tenant) {
            if (row.status === 'pending' || row.status === 'granted') {
              const next: ApprovalRecord = { ...row, status: 'superseded' };
              if (this.store.compareAndSet) {
                if (!await this.store.compareAndSet(binding, row, next)) continue;
              } else {
                await this.store.set(binding, next, Math.max(0, row.expiresAt - Date.now()) / 1000);
              }
              if (row.status === 'pending') await this.release(row);
              this.emit({ type: 'approval', tool, agent: principal.name, approvalId: knownId, ok: false });
            }
          } else if (row.status === 'pending') {
            return { kind: 'pending', id: knownId, url: this.url(knownId) };
          } else if (row.status === 'granted') {
            const grant = await this.store.take<ApprovalRecord>(binding);
            if (grant?.status !== 'granted' || grant.expiresAt <= Date.now()) continue;
            const independent = grant.approverId && grant.approverId !== principal.id;
            if (!options.independent || independent) return { kind: 'approved' };
            this.emit({ type: 'approval', tool, agent: principal.name, approvalId: knownId, ok: false });
          } else if (row.status === 'denied') {
            // Leave the decision available for audit, but report it only once.
            if (this.store.compareAndSet) {
              if (!await this.store.compareAndSet(match, knownId, '')) continue;
            } else await this.store.delete(match);
            return { kind: 'denied', id: knownId };
          }
        }
      }

      const id = randomBytes(18).toString('base64url');
      const now = Date.now();
      const record: ApprovalRecord = {
        id,
        status: 'pending',
        principalId: principal.id,
        principalName: principal.name,
        tenant: principal.tenant,
        tool,
        argsHash,
        args,
        revision: options.revision,
        terms: this.describe?.(tool, args),
        createdAt: now,
        expiresAt: now + this.ttlMs,
      };
      if (!await this.slots(record, true)) {
        if (await this.store.get<string>(match) !== knownId) continue;
        throw new Error(`Too many pending approvals for ${principal.name} (limit ${this.pendingLimit}); decide or withdraw the open ones first`);
      }

      // Replace only the exact index entry we read. An unconditional delete
      // after a decision can erase another worker's newer pending request.
      let claimed = false;
      try {
        await this.store.set(approvalKey(id), record, ttlSeconds);
        if (knownId === undefined && this.store.add) {
          claimed = await this.store.add(match, id, ttlSeconds);
        } else if (knownId !== undefined && this.store.compareAndSet) {
          claimed = await this.store.compareAndSet(match, knownId, id, ttlSeconds);
        } else {
          await this.store.set(match, id, ttlSeconds);
          claimed = true;
        }
      } finally {
        if (!claimed) {
          await this.store.delete(approvalKey(id));
          await this.release(record);
        }
      }
      if (!claimed) continue;
      const request: ApprovalRequest = { id, url: this.url(id), tool, principal, arguments: args, expiresAt: record.expiresAt };
      try {
        this.onRequest?.(request);
      } catch {
        /* a faulty notifier never breaks the call */
      }
      return { kind: 'pending', id, url: request.url };
    }
    throw new Error('Could not create an approval request; try again');
  }

  /**
   * Withdraw a pending approval (e.g. the requester cancelled, or the
   * request was superseded). Returns false when it was already decided.
   * A revoked approval can never authorize the call.
   */
  async revoke(id: string): Promise<boolean> {
    const key = approvalKey(id);
    const record = await this.get(id);
    if (!record || record.status !== 'pending') return false;
    const next: ApprovalRecord = { ...record, status: 'revoked', decidedAt: Date.now() };
    const applied = this.store.compareAndSet
      ? await this.store.compareAndSet(key, record, next)
      : (await this.store.set(key, next), true);
    if (applied) {
      await this.release(record);
      this.emit({ type: 'approval', tool: record.tool, agent: 'revoked', approvalId: id, ok: false });
    }
    return applied;
  }

  async get(id: string): Promise<ApprovalRecord | undefined> {
    const row = await this.store.get<ApprovalRecord>(approvalKey(id));
    return row && row.id === id && row.expiresAt > Date.now() ? row : undefined;
  }

  /** Record a human decision. Only a pending approval can be decided, and only once. */
  async decide(id: string, decision: 'approve' | 'deny', approver?: Approver): Promise<ApprovalRecord | undefined> {
    const key = approvalKey(id);
    const record = await this.get(id);
    if (!record || record.status !== 'pending') return undefined;
    const remainingMs = Math.max(0, record.expiresAt - Date.now());
    const updated: ApprovalRecord = {
      ...record,
      status: decision === 'approve' ? 'granted' : 'denied',
      decidedAt: Date.now(),
      ...(approver
        ? { approverId: approver.id, approverName: approver.name, approverTenant: approver.tenant }
        : {}),
    };
    if (this.store.compareAndSet) {
      // Atomic across workers: exactly one concurrent decision wins.
      const won = await this.store.compareAndSet(key, record, updated, remainingMs / 1000);
      if (!won) return undefined;
    } else {
      // A non-atomic decision could let two workers both "win", so it is
      // refused rather than raced: approvals need a store with compareAndSet.
      throw new Error(
        'Approval decisions need a state store with atomic compareAndSet ' +
          '(MemoryStore and the SQLite/PostgreSQL/Redis adapters provide it).',
      );
    }
    await this.release(record);
    this.emit({
      type: 'approval',
      tool: record.tool,
      agent: approver?.id ?? record.principalName,
      approvalId: id,
      ok: decision === 'approve',
    });
    return updated;
  }

  private async release(record: ApprovalRecord): Promise<void> {
    await this.slots(record, false);
  }

  // Each pending ID owns its own deadline. A fixed-window counter can
  // expire underneath a newer request, or count a slot whose owner expired.
  private async slots(record: ApprovalRecord, reserve: boolean): Promise<boolean> {
    const key = pendingKey(record.principalId);
    for (let attempt = 0; attempt < 64; attempt++) {
      const current = await this.store.get<number | Record<string, number>>(key);
      if (current === undefined && !reserve) return true;
      const now = Date.now();
      const next: Record<string, number> = Object.create(null);
      // On a coordinated upgrade only, convert a legacy numeric counter
      // from authoritative pending records. Unrelated principals stay out.
      if (typeof current === 'number') {
        if (current > 0) for (const binding of await this.store.list('approval:')) {
          const row = await this.store.get<ApprovalRecord>(binding);
          if (row?.status === 'pending' && row.principalId === record.principalId &&
              row.expiresAt > now && binding === approvalKey(row.id)) next[row.id] = row.expiresAt;
        }
      } else {
        for (const [id, expires] of Object.entries(current ?? {})) {
          if (!Number.isSafeInteger(expires)) throw new Error('Invalid pending approval deadline');
          if (expires > now) next[id] = expires;
        }
      }
      const allowed = !reserve || Object.keys(next).length < this.pendingLimit;
      if (reserve && allowed) next[record.id] = record.expiresAt;
      if (!reserve) delete next[record.id];
      if (!allowed && typeof current !== 'number') return false;
      let latest = now + 1000;
      for (const deadline of Object.values(next)) latest = Math.max(latest, deadline);
      const ttl = (latest - now) / 1000;
      if (current === undefined && this.store.add) {
        if (await this.store.add(key, next, ttl)) return allowed;
      } else if (current !== undefined && this.store.compareAndSet) {
        if (await this.store.compareAndSet<number | Record<string, number>>(key, current, next, ttl)) return allowed;
      } else {
        await this.store.set(key, next, ttl);
        return allowed;
      }
    }
    throw new Error('Could not update pending approval slots');
  }

  private emit(event: Omit<AuditEvent, 'ts'> & { ts?: string }): void {
    try {
      this.onEvent?.(event);
    } catch {
      /* a faulty audit sink never breaks the call */
    }
  }
}

// ── The approval page ────────────────────────────────────────────────

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

export function approvalPage(record: ApprovalRecord, token?: string): string {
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
.terms{background:#fff8e6;border:1px solid #f0d48a;padding:.75rem 1rem;border-radius:8px}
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
${record.terms ? `<p class="terms"><strong>What this does:</strong> ${escapeHtml(record.terms)}</p>` : ''}
<p class="muted">Arguments</p>
<pre>${evidence}</pre>
${pending
    ? `<form method="post">
${token ? `<input type="hidden" name="csrf" value="${escapeHtml(token)}">` : ''}
<div class="row">
<button class="approve" name="decision" value="approve">Approve</button>
<button class="deny" name="decision" value="deny">Deny</button>
</div>
</form>
<p class="muted">Expires ${escapeHtml(new Date(record.expiresAt).toISOString())}</p>`
    : record.status === 'superseded'
      ? '<p>These terms changed, so this request was superseded by a newer one. You can close this page.</p>'
      : `<p>This request was ${escapeHtml(record.status)}${record.approverName ? ` by ${escapeHtml(record.approverName)}` : ''}. You can close this page.</p>`}
</body>
</html>`;
}

const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });

const notice = (message: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Approval</title></head>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto"><p>${escapeHtml(message)}</p></body></html>`;

/** Serve GET/POST on `<base>/<id>`: the page a human opens from the approval link. */
export function mountApprovals(gateway: AgentGateway, gate: ApprovalGate, base = '/approvals'): void {
  const prefix = gateway.path(base);
  const options = gateway.options.approvals ?? {};
  const authenticate = options.authenticateApprover;
  // Signs the decision form so a page elsewhere cannot post a decision.
  const secret = options.csrfSecret ?? randomBytes(32).toString('base64url');
  const formToken = (record: ApprovalRecord) =>
    createHmac('sha256', secret).update(`${record.id}:${record.status}:${record.argsHash}`).digest('base64url');

  const authorize = async (req: Request, record: ApprovalRecord, forDecision = false) => {
    if (!authenticate) {
      // Fail closed: the requester knows the approval link, so an
      // unauthenticated page could approve its own request.
      if (forDecision && options.allowAnonymousDecisions !== true) {
        return { ok: false as const, status: 401, reason: 'Approval decisions need an authenticated approver (approvals.authenticateApprover).' };
      }
      return { ok: true as const, approver: undefined };
    }
    const approver = await authenticate(req, record);
    if (!approver) return { ok: false as const, status: 401, reason: 'Sign in to decide this request.' };
    const admin = approver.scopes?.includes('approvals:admin');
    if (!admin && record.tenant && approver.tenant !== record.tenant) {
      // A tenant-scoped request can only be decided inside that tenant.
      return { ok: false as const, status: 403, reason: 'This request belongs to another tenant.' };
    }
    if (options.separateRequester && !admin && approver.id === record.principalId) {
      return { ok: false as const, status: 403, reason: 'The requester cannot approve their own request.' };
    }
    return { ok: true as const, approver };
  };

  gateway.route('GET', `${prefix}/*`, async (req) => {
    const record = await gate.get(idFrom(req, prefix));
    if (!record) return notFound();
    const access = await authorize(req, record);
    if (!access.ok) return html(notice(access.reason), access.status);
    return html(approvalPage(record, authenticate ? formToken(record) : undefined));
  });
  gateway.route('POST', `${prefix}/*`, async (req) => {
    const id = idFrom(req, prefix);
    const record = await gate.get(id);
    if (!record) return notFound();
    const access = await authorize(req, record, true);
    if (!access.ok) return html(notice(access.reason), access.status);
    const form = new URLSearchParams(await req.text());
    if (authenticate && form.get('csrf') !== formToken(record)) {
      return html(notice('This form is stale or did not come from the approval page.'), 403);
    }
    const decision = form.get('decision');
    if (decision !== 'approve' && decision !== 'deny') return json({ error: 'invalid_decision' }, 400);
    const updated = await gate.decide(id, decision, access.approver);
    if (!updated) {
      const existing = await gate.get(id);
      return existing ? html(approvalPage(existing), 409) : notFound();
    }
    return html(approvalPage(updated));
  });
}

const idFrom = (req: Request, prefix: string) => new URL(req.url).pathname.replace(/\/+$/, '').slice(prefix.length + 1);
