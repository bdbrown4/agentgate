import { mediaPreferences } from '../accept.ts';
import type { AgentGateway } from '../gateway.ts';
import { isModernMcpVersion } from '../mcp-versions.ts';
import { anonymousSessionId } from '../middleware.ts';
import type { Principal } from '../types.ts';
import { badRequest, frame, sessionNotFound } from './mcp-http.ts';
import type { McpHandlers, McpRuntime } from './mcp.ts';

interface ActiveStream {
  write: (message: string) => void;
  close: () => void;
}

interface Session {
  id: string;
  streams: Set<ActiveStream>;
  lastUsed: number;
  touched: number;
  inUse: number;
  anonymous: boolean;
  /** Principal that initialized the session. Requests must present the same one. */
  principal: string;
  /** Version agreed at initialize. Requests on this session are served under it. */
  protocolVersion: string;
}

const SESSION_IDLE_MS = 3_600_000;
const MAX_STREAMS_PER_SESSION = 5;

export function createSessions(handlers: McpHandlers) {
  const sessions = new Map<string, Session>();
  const MAX_SESSIONS = handlers.maxSessions ?? 1000;
  const MAX_PER_PRINCIPAL = handlers.maxSessionsPerPrincipal ?? 100;
  if (![MAX_SESSIONS, MAX_PER_PRINCIPAL].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError('MCP session limits must be positive integers');
  }
  let sequence = 0;
  let draining = false;

  function touch(session: Session): void {
    session.lastUsed = Date.now();
    session.touched = ++sequence;
  }

  // Only evict an idle session belonging to this group. Existing streams and
  // outstanding tool calls must survive churn from a different principal.
  function reserveSession(principal: Principal): boolean {
    if (draining) return false;
    const cutoff = Date.now() - SESSION_IDLE_MS;
    let count = 0;
    let idle: Session | undefined;
    for (const [id, session] of sessions) {
      const busy = !!(session.streams.size || session.inUse);
      if (!busy && session.lastUsed < cutoff) {
        sessions.delete(id);
        continue;
      }
      if (
        session.anonymous !== principal.anonymous ||
        (!principal.anonymous && session.principal !== principal.id)
      )
        continue;
      count++;
      if (!busy && (!idle || idle.touched > session.touched)) idle = session;
    }
    if (count < MAX_PER_PRINCIPAL && sessions.size < MAX_SESSIONS) return true;
    return !!idle && sessions.delete(idle.id);
  }

  const runtime: McpRuntime = {
    ids: () => [...sessions.keys()],
    send(sessionId, message) {
      const session = sessions.get(sessionId);
      if (!session) return false;
      for (const stream of session.streams) stream.write(frame(message));
      return true;
    },
    broadcast(message) {
      let written = 0;
      for (const session of sessions.values()) {
        for (const stream of session.streams) {
          stream.write(frame(message));
          written += 1;
        }
      }
      return written;
    },
    close(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) return false;
      for (const stream of session.streams) stream.close();
      sessions.delete(sessionId);
      return true;
    },
    closeAll() {
      draining = true;
      for (const id of sessions.keys()) runtime.close(id);
    },
  };

  function create(principal: Principal, protocolVersion: string) {
    if (!reserveSession(principal)) return;
    // Always mint the id here. An anonymous session derives its owner from
    // the id, so two anonymous visitors never share the same owner.
    const id = crypto.randomUUID();
    sessions.set(id, {
      id,
      protocolVersion,
      streams: new Set(),
      lastUsed: Date.now(),
      touched: ++sequence,
      inUse: 0,
      anonymous: principal.anonymous,
      principal: principal.anonymous ? anonymousSessionId(id) : principal.id,
    });
    return id;
  }

  function acquire(id: string) {
    const session = sessions.get(id);
    if (!session) return;
    session.inUse++;
    touch(session);
    return () => {
      session.inUse--;
      touch(session);
    };
  }

  const active: ReadonlyMap<string, Session> = sessions;
  return { create, acquire, touch, sessions: active, runtime };
}

export function mountSessionRoutes(gateway: AgentGateway, legacy: ReturnType<typeof createSessions>) {
  const { sessions, touch, runtime } = legacy;
  // Server-initiated messages: one long-lived SSE stream per session.
  gateway.authRoute('GET', gateway.path('/mcp'), async (req, resolveAuth) => {
    // The GET stream was removed in MCP 2026-07-28; legacy sessions still use it.
    const version = req.headers.get('mcp-protocol-version');
    if (version && isModernMcpVersion(version)) return new Response(null, { status: 405 });
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    const sessionId = req.headers.get('mcp-session-id');
    if (!sessionId) return badRequest('Mcp-Session-Id header is required for the SSE stream');
    const [sse] = mediaPreferences(req.headers.get('accept'), 'text/event-stream', 'application/json');
    if (!sse.explicit || !sse.quality) {
      return badRequest('Accept must include text/event-stream');
    }
    const session = sessions.get(sessionId);
    if (!session || session.principal !== auth.principal.id) return sessionNotFound();
    touch(session);
    if (session.streams.size >= MAX_STREAMS_PER_SESSION)
      return badRequest('Too many open streams for this session');

    const encoder = new TextEncoder();
    let stop: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let ping: ReturnType<typeof setInterval> | undefined;
        const streamEntry: ActiveStream = {
          write(message) {
            try {
              controller.enqueue(encoder.encode(message));
            } catch {
              /* stream already closed */
            }
          },
          close() {
            if (!session.streams.delete(streamEntry)) return;
            req.signal?.removeEventListener('abort', streamEntry.close);
            if (ping !== undefined) clearInterval(ping);
            touch(session);
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          },
        };
        stop = streamEntry.close;
        session.streams.add(streamEntry);
        // Some Fetch hosts only signal abort, others cancel the body as well.
        if (req.signal?.aborted) return stop();
        req.signal?.addEventListener('abort', stop, { once: true });
        streamEntry.write(': connected\n\n');
        ping = setInterval(() => streamEntry.write(': ping\n\n'), 15_000);
        ping.unref?.();
      },
      cancel() {
        stop?.();
      },
    });
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' },
    });
  });

  // Clients may end their session explicitly.
  gateway.authRoute('DELETE', gateway.path('/mcp'), async (req, resolveAuth) => {
    // Sessions were removed in MCP 2026-07-28.
    const version = req.headers.get('mcp-protocol-version');
    if (version && isModernMcpVersion(version)) return new Response(null, { status: 405 });
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    const sessionId = req.headers.get('mcp-session-id');
    // Ownership policy for destructive lifecycle actions:
    // - Authenticated sessions: only the principal that created the session.
    // - Anonymous sessions: a session id is a shared bearer value, so two
    //   anonymous callers presenting it are indistinguishable and ownership
    //   cannot be established independently. Refuse (the MCP spec allows
    //   405) and let idle expiry end the session. See README "Ending a
    //   session".
    if (auth.principal.anonymous) return new Response(null, { status: 405, headers: { allow: 'GET, POST' } });
    if (!sessionId || sessions.get(sessionId)?.principal !== auth.principal.id) return sessionNotFound();
    runtime.close(sessionId);
    return new Response(null, { status: 204 });
  });
}
