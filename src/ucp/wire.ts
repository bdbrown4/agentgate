import { UcpError } from './operations.ts';
import { record } from './profiles.ts';

const maxBytes = 256 * 1024;
const jsonMedia = /^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i;
export const bad = () => new UcpError(400, 'invalid_request', 'Invalid UCP request');

export async function bytes(request: Request, json: boolean) {
  if ((json && !jsonMedia.test(request.headers.get('content-type') ?? '')) ||
      (request.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity') {
    throw new UcpError(415, 'invalid_request', 'Expected uncompressed UTF-8 application/json');
  }
  const declared = request.headers.get('content-length');
  if (declared !== null && !/^\d+$/.test(declared)) throw bad();
  const tooLarge = new UcpError(413, 'request_too_large', 'UCP body exceeds 256 KiB');
  if (Number(declared) > maxBytes) throw tooLarge;
  if (request.signal.aborted || request.bodyUsed || request.body?.locked) throw bad();
  if (!request.body) {
    if (json || Number(declared)) throw bad();
    return new Uint8Array();
  }

  const reader = request.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const timeout = new UcpError(408, 'request_timeout', 'UCP body read timed out');
  let expired = false;
  const timer = setTimeout(() => { expired = true; cancel(); }, 10_000);
  request.signal.addEventListener('abort', cancel, { once: true });
  const data = new Uint8Array(declared === null ? maxBytes : Number(declared));
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (expired) throw timeout;
      if (request.signal.aborted) throw bad();
      if (done) break;
      if (!json || !value.byteLength) throw bad();
      if (size + value.byteLength > maxBytes) throw tooLarge;
      if (size + value.byteLength > data.length) throw bad();
      data.set(value, size);
      size += value.byteLength;
    }
    if (declared !== null && size !== data.length) throw bad();
    return data.subarray(0, size);
  } catch (error) {
    cancel();
    throw error === tooLarge || error === timeout ? error : bad();
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

// JSON.parse validates syntax but overwrites duplicate keys. Signed bytes and
// parsed arguments must have a single interpretation, including escaped keys.
function checkMembers(text: string) {
  const stack: (Set<string> | null)[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      if (stack.length >= 48) throw bad();
      stack.push(ch === '{' ? new Set() : null);
    } else if (ch === '}' || ch === ']') stack.pop();
    else if (ch === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] === ':') {
        const key: string = JSON.parse(text.slice(start, i + 1));
        const keys = stack.at(-1);
        if (!keys || keys.has(key)) throw bad();
        keys.add(key);
      }
    }
  }
}

export function jsonBody(data: Uint8Array) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    const body: unknown = JSON.parse(text);
    if (!record(body)) throw bad();
    checkMembers(text);
    // At this point the nesting depth is bounded.
    JSON.stringify(body, (_key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw bad();
      return value;
    });
    return body;
  } catch { throw bad(); }
}
