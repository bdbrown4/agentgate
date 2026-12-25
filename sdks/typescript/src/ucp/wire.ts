import { UcpError } from './operations.ts';
import { parseJsonObject } from '../strict-json.ts';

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

export function jsonBody(data: Uint8Array) {
  try { return parseJsonObject(data); }
  catch { throw bad(); }
}
