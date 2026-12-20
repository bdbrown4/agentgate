/** Only the hosted demo imports this file. No events or identifiers in the SDK. */
const pages = 'https://bdbrown4.github.io';
const events = ['docs_view', 'playground_run', 'demo_discovery', 'demo_list', 'demo_tool'] as const;
type Count = typeof events[number];
type Write = (event: Count) => Promise<void>;
type Background = (task: Promise<void>) => void;

export type PrivateStore = {
  get(path: string, options: {access: 'private'; useCache: false; abortSignal: AbortSignal}):
    Promise<null | {stream: ReadableStream<Uint8Array> | null; blob: {etag: string}}>;
  put(path: string, data: string, options: {
    access: 'private'; contentType: 'application/json'; addRandomSuffix: false; ttlDays: number;
    allowOverwrite: boolean; ifMatch?: string; abortSignal: AbortSignal;
  }): Promise<unknown>;
};

function empty(date: string) {
  return { date, writes: 0, docs_view: 0, playground_run: 0, demo_discovery: 0, demo_list: 0, demo_tool: 0 };
}
type Daily = ReturnType<typeof empty>;

// Bounded, daily UTC rollups. TTL writes cost three advanced operations. Stop
// after 18 successful batches per day (1,674 operations in 31 days) to leave
// headroom for conflicts and maintenance. This is a best-effort lower bound.
const maxWrites = 18;
export function dailyWriter(env: NodeJS.ProcessEnv, store: PrivateStore, now = Date.now, pauseMs = 2400): Write | undefined {
  if (env.VERCEL_ENV !== 'production' || !(env.BLOB_READ_WRITE_TOKEN || env.BLOB_STORE_ID)) return;
  const batches = new Map<string, {delta: Daily; task: Promise<void>}>();
  let capped = '';
  let cooldown = 0;

  async function save(delta: Daily) {
    const date = delta.date;
    const path = 'ag/daily/' + date + '.json';
    const signal = AbortSignal.timeout(3600);
    for (let i = 0; i < 3; i++) {
      const current = await store.get(path, { access: 'private', useCache: false, abortSignal: signal });
      const etag = current?.blob.etag;
      if (current && (!etag || !current.stream)) return;
      const old = current ? await new Response(current.stream).json() : empty(date);
      if (old.date !== date || !Number.isSafeInteger(old.writes) || old.writes < 0) return;
      if (old.writes >= maxWrites) { capped = date; return; }
      const next = empty(date);
      next.writes = old.writes + 1;
      for (const key of events) {
        if (!Number.isSafeInteger(old[key]) || old[key] < 0) return;
        next[key] = old[key] + delta[key];
      }
      try {
        // A create must not overwrite a competing first write. Subsequent
        // updates compare the ETag, rereading on conflict before adding again.
        await store.put(path, JSON.stringify(next), {
          access: 'private', contentType: 'application/json', addRandomSuffix: false,
          ttlDays: 89, allowOverwrite: !!etag, ...(etag ? { ifMatch: etag } : {}), abortSignal: signal,
        });
        if (next.writes === maxWrites) capped = date;
        return;
      } catch (err) {
        // Never retry a timeout or ambiguous result. Only a definite collision.
        if (!(err instanceof Error) || !/precondition|already exists|etag.*match/i.test(err.name+' '+err.message)) throw err;
      }
    }
  }

  return async event => {
    if (!events.includes(event)) return;
    const ms = now(), date = new Date(ms).toISOString().slice(0, 10);
    if (date === capped || ms < cooldown) return;
    let batch = batches.get(date);
    if (!batch) {
      const delta = empty(date);
      const task = new Promise<void>(resolve => setTimeout(resolve, pauseMs)).then(async () => {
        batches.delete(date);
        try { await save(delta); }
        catch { cooldown = now() + 60_000; } // Fail quietly, never log the store or request.
      });
      batch = { delta, task };
      batches.set(date, batch);
    }
    batch.delta[event]++;
    return batch.task;
  };
}

// Limit both fixed-length and chunked input. Decode only one exact event name.
async function readEvent(request: Request) {
  if (!request.body || Number(request.headers.get('content-length')) > 14) return;
  const reader = request.body.getReader();
  const data = new Uint8Array(14);
  let n = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  try {
    timer = setTimeout(() => { expired = true; void reader.cancel().catch(() => {}); }, 1000);
    while (true) {
      const { done, value } = await reader.read();
      if (expired || request.signal.aborted) return;
      if (done) break;
      if (n + value.length > data.length) { void reader.cancel().catch(() => {}); return; }
      data.set(value, n);
      n += value.length;
    }
    const event = new TextDecoder('utf-8', { ignoreBOM: true }).decode(data.subarray(0, n));
    if (event === 'docs_view' || event === 'playground_run') return event;
  } catch { /* A broken request supplies no measurement. */ }
  finally { clearTimeout(timer); reader.releaseLock(); }
}

export async function pagesCount(request: Request, write: Write | undefined, waitUntil: Background) {
  const headers = new Headers({ 'cache-control': 'no-store', vary: 'Origin' });
  const end = (status: number) => new Response(null, { status, headers });
  if (request.headers.get('origin') !== pages) return end(403);
  headers.set('access-control-allow-origin', pages);
  if (request.method !== 'POST') { headers.set('allow', 'POST'); return end(405); }
  if (request.headers.get('dnt') === '1' || request.headers.get('sec-gpc') === '1' ||
      request.headers.get('x-agentgate-check') === '1') return end(204);
  if (new URL(request.url).search || request.headers.has('authorization') || request.headers.has('cookie') ||
      request.headers.has('referer') || !/^text\/plain(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '')) return end(400);
  const event = await readEvent(request);
  if (!event) return end(400);
  if (write) waitUntil(write(event).catch(() => {}));
  return end(204);
}
