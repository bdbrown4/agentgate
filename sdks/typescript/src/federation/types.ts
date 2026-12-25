import type { McpToolAnnotations } from '../surfaces/mcp.ts';
import type { FederationInventory } from './inventory.ts';

/** Every upstream is operator-configured. Caller headers are never copied. */
export interface FederationSource {
  namespace: string;
  /** Fixed JSON-RPC endpoint. Use HTTPS, or opt in to HTTP on loopback for local tests. */
  url: string;
  allowLoopback?: boolean;
  /** Maximum time per HTTP exchange in milliseconds. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** Host-owned service headers, evaluated for each outbound request. */
  headers?: () => HeadersInit | Promise<HeadersInit>;
  /** Optional application transport, useful for injecting a service binding. */
  fetch?: typeof fetch;
}

export interface FederatedAccess {
  public?: boolean;
  scopes?: string[];
}

export interface FederatedMcp extends FederationSource {
  /** Only named tools are imported. Each needs an explicit local access policy. */
  tools: Record<string, FederatedAccess & {
    requiresApproval?: boolean;
    /** Publish only these host-reviewed hints. Upstream annotations are never inherited. */
    annotations?: McpToolAnnotations;
  }>;
  protocolVersion?: '2025-11-25' | '2026-07-28';
}

export interface FederatedA2A extends FederationSource, FederatedAccess {
  /** A same-origin card URL or relative path. Defaults to /.well-known/agent-card.json. */
  cardUrl?: string;
  skills: string[];
  version?: '0.3' | '1.0';
}

/** A single exchange or a suppressed startup. No URLs, headers or caller data. */
export interface FederationEvent {
  protocol: 'mcp' | 'a2a';
  namespace: string;
  operation: string;
  outcome: 'ok' | 'failed' | 'blocked' | 'timeout' | 'cancelled';
  durationMs: number;
}

export interface FederationControls {
  /** Exact HTTPS origins. Supplying this selects the public-only Node transport. [] allows none. */
  allowedOrigins?: readonly string[];
  /** Checked before discovery and each outbound exchange. Only true permits traffic. */
  enabled?: boolean | (() => boolean | Promise<boolean>);
  /** Best-effort observation. The gateway never waits for the sink. */
  onEvent?: (event: FederationEvent) => void | Promise<void>;
}

export interface FederationOptions {
  mcp?: FederatedMcp[];
  a2a?: FederatedA2A[];
  controls?: FederationControls;
  /** Optional private recorder. Allocate a separate recorder per startup attempt. */
  inventory?: FederationInventory;
}
