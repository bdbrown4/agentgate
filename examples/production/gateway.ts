/**
 * Production-shaped AgentGate instance for the E1 reference: OIDC-verified
 * humans, per-tenant assistant credentials, shared SQLite state across
 * instances, human approvals, durable audit delivery and metrics.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createAgentGateway, type AgentGateway } from '../../sdks/typescript/src/index.ts';
import { createSqliteStore } from '../../sdks/typescript/src/state/sqlite.ts';
import type { Approver, AuditEvent, Principal } from '../../sdks/typescript/src/types.ts';
import { createAuditSink, type AuditRecord, type AuditSink } from './audit-sink.ts';
import { createMetrics, count, observe, type MetricRegistry } from './metrics.ts';
import type { OidcClaims } from './idp.ts';
import { fetchCatalog } from './catalog.ts';

export interface TenantAssistant {
  /** The bearer token the assistant presents. Treat as a secret. */
  key: string;
  name: string;
  scopes: string[];
}

export interface Tenant {
  id: string;
  name: string;
  assistants: TenantAssistant[];
}

export interface ProductionOptions {
  /** SQLite file shared by every instance of this deployment. */
  statePath: string;
  /** Directory for the durable audit queue. */
  auditDir: string;
  tenants: Tenant[];
  catalogUrl: string;
  deliverAudit: (batch: AuditRecord[]) => Promise<void>;
  /** Verifies a human's OIDC token (the approval page / console identity). */
  verifyHuman?: (token: string) => Promise<OidcClaims>;
  metrics?: MetricRegistry;
  siteUrl?: string;
  approvalTtlMs?: number;
  rateLimit?: { max: number; windowMs: number };
}

export interface ProductionGateway {
  gateway: AgentGateway;
  audit: AuditSink;
  metrics: MetricRegistry;
  /** Principal id -> tenant, so a test or operator can map identities. */
  identities: Map<string, { tenant: string; assistant: string }>;
}

const hash8 = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 8);

export function createProductionGateway(options: ProductionOptions): ProductionGateway {
  const metrics = options.metrics ?? createMetrics();
  const db = new DatabaseSync(options.statePath);
  // Production durability settings: WAL keeps readers and the writer from
  // blocking each other, NORMAL still fsyncs at checkpoints. Without this the
  // rate-limit counter's per-request transaction fsyncs on every call.
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  const store = createSqliteStore(db);
  const audit = createAuditSink({
    dir: options.auditDir,
    deliver: options.deliverAudit,
    metrics,
  });
  const identities = new Map<string, { tenant: string; assistant: string }>();

  const assistantByKey = new Map<string, { tenant: Tenant; assistant: TenantAssistant }>();
  for (const tenant of options.tenants) {
    for (const assistant of tenant.assistants) {
      const id = `key:${hash8(assistant.key)}`;
      if (assistantByKey.has(assistant.key)) throw new Error(`duplicate assistant key for ${id}`);
      assistantByKey.set(assistant.key, { tenant, assistant });
      identities.set(id, { tenant: tenant.id, assistant: assistant.name });
    }
  }

  const verifyAssistant = (token: string): Principal | undefined => {
    const match = assistantByKey.get(token);
    if (!match) return undefined;
    return {
      id: `key:${hash8(token)}`,
      name: `${match.tenant.name} / ${match.assistant.name}`,
      scopes: match.assistant.scopes,
      anonymous: false,
      tenant: match.tenant.id,
    };
  };

  const gateway = createAgentGateway({
    site: {
      name: 'Acme Supply',
      description: 'Production reference deployment of AgentGate.',
      url: options.siteUrl ?? 'http://127.0.0.1:3400',
    },
    state: store,
    rateLimit: {
      max: options.rateLimit?.max ?? 600,
      windowMs: options.rateLimit?.windowMs ?? 60_000,
      store,
    },
    auth: {
      required: true,
      verify: (token) => verifyAssistant(token),
    },
    approvals: {
      require: ['create_quote'],
      ttlMs: options.approvalTtlMs ?? 5 * 60 * 1000,
      csrfSecret: 'production-reference-csrf-secret',
      describe: (tool, args) =>
        `${tool} with ${JSON.stringify(args)} - the quote is drafted, nothing is charged.`,
      authenticateApprover: async (request) => {
        const header = request.headers.get('authorization') ?? '';
        const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
        if (!token || !options.verifyHuman) return undefined;
        const claims = await options.verifyHuman(token);
        return {
          id: `oidc:${claims.sub}`,
          name: claims.name ?? claims.email ?? claims.sub,
          ...(claims.tenant ? { tenant: claims.tenant } : {}),
        } satisfies Approver;
      },
    },
    mcp: {
      tools: [
        {
          name: 'catalog_search',
          description: 'Search the product catalog.',
          scopes: ['catalog:read'],
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
          handler: async (args: { query: string }) => {
            const started = performance.now();
            const { body } = await fetchCatalog(options.catalogUrl, `/search?q=${encodeURIComponent(args.query)}`);
            const upstreamMs = performance.now() - started;
            return {
              content: [{ type: 'text', text: JSON.stringify(body) }],
              // Lets benchmarks measure gateway-added latency excluding upstream wait.
              structuredContent: { upstreamMs: Number(upstreamMs.toFixed(3)) },
            };
          },
        },
        {
          name: 'create_quote',
          description: 'Draft a quote for a product. A human must approve it.',
          scopes: ['quotes:read'],
          requiresApproval: true,
          inputSchema: {
            type: 'object',
            properties: { productId: { type: 'string' }, quantity: { type: 'number' } },
            required: ['productId', 'quantity'],
          },
          handler: async (args: { productId: string; quantity: number }) => {
            const { body } = await fetchCatalog(options.catalogUrl, `/product/${encodeURIComponent(args.productId)}`);
            const product = body as { id: string; price: number } | { error: string };
            if ('error' in product) {
              return { content: [{ type: 'text', text: 'No such product.' }], isError: true };
            }
            const total = product.price * args.quantity;
            return {
              content: [{ type: 'text', text: `Quote for ${args.quantity} x ${product.id}: $${total}` }],
              structuredContent: { productId: product.id, quantity: args.quantity, total },
            };
          },
        },
      ],
    },
    onEvent: (event: AuditEvent) => {
      audit.append(event);
      recordEvent(metrics, event);
    },
  });

  return { gateway, audit, metrics, identities };
}

/** Turns audit events into the dashboard's counters and latency histogram. */
export function recordEvent(metrics: MetricRegistry, event: AuditEvent): void {
  if (event.type === 'request') {
    count(metrics, 'agentgate_requests_total', 'Gateway requests by status', {
      status: String(event.status ?? 0),
    });
    if (typeof event.durationMs === 'number') {
      observe(metrics, 'agentgate_request_duration_ms', 'Gateway request duration', event.durationMs);
    }
  } else if (event.type === 'tool_call') {
    count(metrics, 'agentgate_tool_calls_total', 'Tool calls by tool and outcome', {
      tool: event.tool ?? 'unknown',
      ok: String(event.ok ?? false),
    });
    if (event.ok === false) {
      count(metrics, 'agentgate_tool_call_denials_total', 'Tool calls that were denied or failed', {
        tool: event.tool ?? 'unknown',
      });
    }
  } else if (event.type === 'approval') {
    count(metrics, 'agentgate_approval_events_total', 'Approval events by outcome', {
      outcome: event.ok ? 'granted' : 'not_granted',
    });
    if (event.ok) count(metrics, 'agentgate_approvals_total', 'Approvals granted');
  }
}
