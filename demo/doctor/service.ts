import { isIP } from 'node:net';
import { probePublishedSite } from '../../sdks/typescript/src/doctor.ts';
import { publicHttpsRequest, PublicDestinationError } from '../../sdks/typescript/src/public-https.ts';

type Transport = Parameters<typeof probePublishedSite>[1];
type Report = Awaited<ReturnType<typeof probePublishedSite>>;
const publicPage = /^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[a-z0-9._~/-]*)?$/i;
const permittedRpc = new Set(['initialize', 'notifications/initialized', 'server/discover', 'tools/list']);

// Accept literal public web page addresses. DNS is checked for every actual
// connection by publicHttpsRequest, including the initial page.
export function pageAddress(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 512 || !publicPage.test(value)) return;
  try {
    const url = new URL(value);
    const name = url.hostname;
    if (isIP(name) || !name.includes('.') || name.length > 253 ||
        /(?:^|\.)(?:localhost|local|internal|arpa|invalid|test|example|onion)$/.test(name) ||
        name.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return;
    return url;
  } catch { return; }
}

export type Problem = 'unavailable' | 'redirect' | 'html' | 'limit' | 'timeout' | 'address';
export class CheckError extends Error {
  readonly reason: Problem;
  constructor(reason: Problem) { super(reason); this.reason = reason; }
}

// Detailed checks can contain remote messages, URLs and tool definitions.
// Send only locally generated assessments, counts and known status fields.
function project(report: Report) {
  const visible = ['front-door.links', 'front-door.markdown', 'catalog.entries',
    'mcp.connection-card', 'mcp.handshake', 'mcp.tools-list', 'mcp.tool-card-matches'];
  const checks = report.checks.filter(c => visible.includes(c.id)).map(({id, status}) => ({id, status}));
  const protocol = report.handshake?.protocolVersion;
  return {
    version: 1, agentgate: report.agentgate, checkedAt: new Date().toISOString(),
    durationMs: report.durationMs, assessments: report.assessments, checks,
    tools: report.assessments.connection.outcome === 'ready' ? report.tools.count : null,
    toolCalls: 0, protocol: typeof protocol === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(protocol) ? protocol : null,
  };
}

export async function checkPage(page: URL, signal: AbortSignal, send: Transport = publicHttpsRequest) {
  const deadline = AbortSignal.timeout(11_000);
  let count = 0;
  let failure: Problem | undefined;
  const report = await probePublishedSite(page.href, async (target, init) => {
    if (failure) throw new CheckError(failure);
    if (++count > 24) throw new CheckError(failure = 'limit');
    const method = init.method ?? 'GET';
    if (target.origin !== page.origin || target.username || target.password || target.search ||
        target.hash || target.href.length > 1536 || !['GET', 'HEAD', 'POST'].includes(method))
      throw new CheckError('address');
    if (method === 'POST') {
      if (typeof init.body !== 'string' || init.body.length > 8192 ||
          !permittedRpc.has(JSON.parse(init.body).method)) throw new CheckError(failure = 'limit');
    }
    const headers = new Headers();
    for (const name of ['accept', 'content-type', 'mcp-method', 'mcp-protocol-version', 'mcp-session-id']) {
      const value = init.headers.get(name);
      if (value && value.length <= 1024) headers.set(name, value);
    }
    headers.set('user-agent', 'AgentGate-Doctor (+https://bdbrown4.github.io/agentgate/doctor/)');
    const combined = AbortSignal.any([deadline, signal, init.signal]);
    combined.throwIfAborted();
    try {
      const response = await send(target, {
        method, headers, body: init.body, signal: combined, redirect: 'manual', credentials: 'omit',
      });
      if (count === 1 && response.status !== 200) {
        await response.body?.cancel();
        failure = response.status >= 300 && response.status < 400 ? 'redirect' : 'unavailable';
        throw new CheckError(failure);
      }
      return response;
    } catch (error) {
      if (error instanceof PublicDestinationError) failure = 'address';
      if (count === 1 && combined.aborted) failure = 'timeout';
      throw error;
    }
  });
  if (deadline.aborted || signal.aborted) throw new CheckError('timeout');
  if (failure) throw new CheckError(failure);
  if (report.checks.some(c => c.id === 'home.content-type' && c.status !== 'pass')) throw new CheckError('html');
  if (report.incomplete) throw new CheckError('unavailable');
  if (report.toolCalls !== 0) throw new CheckError('unavailable');
  return project(report);
}
