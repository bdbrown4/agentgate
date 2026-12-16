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
  tools: Record<string, FederatedAccess & { requiresApproval?: boolean }>;
  protocolVersion?: '2025-11-25' | '2026-07-28';
}

export interface FederatedA2A extends FederationSource, FederatedAccess {
  /** A same-origin card URL or relative path. Defaults to /.well-known/agent-card.json. */
  cardUrl?: string;
  skills: string[];
  version?: '0.3' | '1.0';
}

export interface FederationOptions {
  mcp?: FederatedMcp[];
  a2a?: FederatedA2A[];
}
