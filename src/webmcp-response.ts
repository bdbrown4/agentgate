interface RpcReply {
  id?: string | number | null;
  result?: any;
  error?: { message?: string; code?: number };
}

/**
 * Read one Streamable HTTP POST reply. Keep this function self-contained:
 * the standalone WebMCP script embeds its JS alongside the browser client.
 */
export async function readWebMcpResponse(
  response: Response, id: string | number, signal?: AbortSignal, maxBytes = 16 * 1024 * 1024,
): Promise<RpcReply> {
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const sse = type === 'text/event-stream';
  if (!response.body) throw new Error('Empty MCP response');
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    if (!sse && type !== 'application/json') throw new Error('Unsupported MCP response type');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let remaining = maxBytes; // Includes progress events and incomplete lines.
    function reply(text: string): RpcReply | undefined {
      let message;
      try { message = JSON.parse(text); } catch { throw new Error('Invalid MCP response'); }
      if (message?.jsonrpc !== '2.0') throw new Error('Invalid MCP response');
      // Progress notifications and server requests can precede our response.
      if ('method' in message) return;
      if (message.id !== id && !(message.id === null && message.error)) return;
      if (('result' in message) === ('error' in message)) throw new Error('Invalid MCP response');
      return message;
    }

    let pending = '';
    let previousCR = false;
    let event = '';
    let data = '';
    while (true) {
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      remaining -= value?.byteLength ?? 0;
      if (remaining < 0) throw new Error(maxBytes === 16 * 1024 * 1024
        ? 'MCP response exceeds 16 MiB' : 'MCP response exceeds ' + maxBytes + ' bytes');
      let chunk = decoder.decode(value, { stream: !done });
      if (!sse) {
        pending += chunk;
        if (done) {
          const message = reply(pending);
          if (message) return message;
          throw new Error('Mismatched MCP response');
        }
        continue;
      }
      // SSE dispatches only at a blank line. Process a final CR immediately,
      // even if the server keeps the connection open after the last event.
      if (done) throw new Error('MCP stream ended before the matching reply');
      if (!chunk) continue;
      if (previousCR && chunk.startsWith('\n')) chunk = chunk.slice(1);
      previousCR = chunk.endsWith('\r');
      let start = 0;
      for (const newline of chunk.matchAll(/\r\n|[\r\n]/g)) {
        const line = pending + chunk.slice(start, newline.index);
        start = newline.index + newline[0].length;
        pending = '';
        if (!line) {
          if ((!event || event === 'message') && data.trim()) {
            const message = reply(data);
            if (message) return message;
          }
          event = data = '';
          continue;
        }
        // A field without a colon has an empty value. Strip one optional space.
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') data += value + '\n';
        if (field === 'event') event = value;
      }
      pending += chunk.slice(start);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    // Never wait for a server that keeps streaming after a terminal reply.
    cancel();
    reader.releaseLock();
  }
}
