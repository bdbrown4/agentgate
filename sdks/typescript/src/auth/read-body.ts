/** Read at most `max` bytes of a body; undefined when it is larger (the rest is cancelled). */
export const readCapped = async (res: Request | Response, max: number): Promise<string | undefined> => {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > max) {
        void reader.cancel('body too large').catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    void reader.cancel().catch(() => undefined);
    return undefined;
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
};
