import type { Principal } from '../types.ts';
import type { A2ATask } from './a2a.ts';

/**
 * One handler, optionally attached to one task. Several continuations can
 * be active together. A disconnect only stops work without a persisted task.
 */
export class ActiveCall {
  readonly controller = new AbortController();
  readonly principal: Principal;
  private readonly inflight: Map<string, Set<ActiveCall>>;
  private readonly request: AbortSignal;
  private id?: string;
  canceled?: A2ATask;
  disconnected = false;
  resume?: () => void;

  constructor(req: Request, principal: Principal, inflight: Map<string, Set<ActiveCall>>) {
    this.principal = principal;
    this.inflight = inflight;
    this.request = req.signal;
    if (this.request.aborted) this.disconnect();
    else this.request.addEventListener('abort', this.disconnect, { once: true });
  }

  bind(id: string): boolean {
    if (this.id) return this.id === id;
    this.id = id;
    const group = this.inflight.get(id) ?? new Set();
    group.add(this);
    this.inflight.set(id, group);
    return true;
  }

  disconnect = (): void => {
    this.disconnected = true;
    if (!this.id) this.controller.abort('disconnect');
    this.resume?.();
  };

  cancel(snapshot: A2ATask): void {
    this.canceled = snapshot;
    this.controller.abort('cancelled');
    this.resume?.();
  }

  close(): void {
    this.request.removeEventListener('abort', this.disconnect);
    if (!this.id) return;
    const group = this.inflight.get(this.id);
    group?.delete(this);
    if (!group?.size) this.inflight.delete(this.id);
  }

  /**
   * Allow a cooperative handler to finish its cancellation callback. A
   * handler ignoring its signal cannot hold the RPC open indefinitely.
   */
  async wait<T>(work: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { signal } = this.controller;
    let abort!: () => void;
    const stopped = new Promise<undefined>((resolve) => {
      abort = () => {
        if (this.canceled) timer = setTimeout(() => resolve(undefined), 250);
        else resolve(undefined);
      };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([work, stopped]);
    } catch (err) {
      if (signal.aborted) return undefined;
      throw err;
    } finally {
      signal.removeEventListener('abort', abort);
      clearTimeout(timer);
    }
  }
}

// Keep a cooperative handler's cancellation details in its final status
// event. The authoritative stored snapshot is never rewritten by a late event.
function cancellation(snapshot: A2ATask, event: unknown): unknown {
  const value = event as { kind?: string; taskId?: string; status?: { state?: string } } | undefined;
  return value?.kind === 'status-update' && value.taskId === snapshot.id && value.status?.state === 'canceled'
    ? value : snapshot;
}

/** Drain accepted tasks to storage even if the stream is no longer being read. */
export function streamResult(
  id: string | number | null,
  result: unknown,
  active: ActiveCall,
  persist: (event: unknown) => Promise<A2ATask | undefined>,
  convert: (event: unknown) => unknown,
  publicError: (err: unknown) => unknown,
): Response {
  const encoder = new TextEncoder();

  async function pump(controller: ReadableStreamDefaultController<Uint8Array>) {
    const write = (payload: unknown) => {
      if (!active.disconnected) controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
    };
    const send = (event: unknown) => write({ jsonrpc: '2.0', id, result: convert(event) });
    let iterator: AsyncIterator<unknown> | undefined;
    let done = false;
    try {
      if (result && typeof result === 'object' && Symbol.asyncIterator in result) {
        iterator = (result as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      }
      for (;;) {
        const next = iterator ? await active.wait(iterator.next()) : { value: result, done: false };
        done = next?.done === true;
        if (active.canceled) {
          send(cancellation(active.canceled, next?.value));
          break;
        }
        if (done || !next || active.controller.signal.aborted) break;
        const terminal = await persist(next.value);
        send(terminal ?? next.value);
        if (terminal || !iterator) break;
        // Bounded backpressure while connected. A dropped reader releases
        // this wait; subsequent iterations only perform persistence.
        if (!active.disconnected && !active.canceled && (controller.desiredSize ?? 0) <= 0) {
          await new Promise<void>((resolve) => { active.resume = resolve; });
          active.resume = undefined;
        }
      }
    } catch (err) {
      write({ jsonrpc: '2.0', id, error: publicError(err) });
    } finally {
      active.close();
      if (!done && iterator?.return) {
        // An iterator could still be blocked in next(). Don't hold the
        // stream open waiting for that handler after explicit cancellation.
        void Promise.resolve().then(() => iterator?.return?.()).catch(() => {});
      }
      try { controller.close(); } catch { /* reader disconnected */ }
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) { void pump(controller); },
    pull() { active.resume?.(); },
    cancel: active.disconnect,
  }, { highWaterMark: 64 });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
}
