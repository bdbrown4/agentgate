import { randomUUID } from 'node:crypto';
import type { StateStore } from '../state.ts';

const lifetime = 30;
type Marker = { owner: string } & Record<string, unknown>;

export class CheckoutLeaseLost extends Error {
  constructor() { super('The checkout request no longer owns the session'); }
}

/**
 * Work in progress and a cached reply have different lifetimes. A worker
 * must still own the marker to replace it, even after a long provider call.
 */
export class CheckoutLease {
  private readonly timer: ReturnType<typeof setInterval>;
  private refreshing?: Promise<void>;
  private lost = false;
  private done = false;
  private readonly store: StateStore;
  private readonly key: string;
  private readonly marker: Marker;

  private constructor(store: StateStore, key: string, marker: Marker) {
    this.store = store;
    this.key = key;
    this.marker = marker;
    this.timer = setInterval(() => {
      if (this.refreshing || this.done || this.lost) return;
      this.refreshing = store.compareAndSet!(key, marker, marker, lifetime)
        .then(won => { if (!won) this.lost = true; })
        .catch(() => { this.lost = true; })
        .finally(() => { this.refreshing = undefined; });
    }, lifetime * 1000 / 3);
    this.timer.unref?.();
  }

  static async acquire(store: StateStore, key: string, fields: Record<string, unknown>): Promise<CheckoutLease | undefined> {
    const marker = { ...fields, owner: randomUUID() };
    const previous = await store.get<Record<string, unknown>>(key);
    if (previous !== undefined && previous.status !== 'released' && previous.active !== false) return;
    try {
      const won = previous === undefined
        ? await store.add!(key, marker, lifetime)
        : await store.compareAndSet!(key, previous, marker, lifetime);
      if (!won) return;
    } catch (cause) {
      // A committed write can lose its acknowledgment.
      if ((await store.get<Marker>(key))?.owner !== marker.owner) throw cause;
    }
    return new CheckoutLease(store, key, marker);
  }

  async check(): Promise<void> {
    if (this.lost || this.done || (await this.store.get<Marker>(this.key))?.owner !== this.marker.owner) {
      throw new CheckoutLeaseLost();
    }
  }

  async finish(reply: unknown, ttl: number): Promise<void> {
    clearInterval(this.timer);
    await this.refreshing;
    if (this.lost || this.done || !await this.store.compareAndSet!<unknown>(this.key, this.marker, reply, ttl)) {
      throw new CheckoutLeaseLost();
    }
    this.done = true;
  }

  async release(): Promise<void> {
    if (this.done) return;
    this.done = true;
    clearInterval(this.timer);
    await this.refreshing;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.store.compareAndSet!<unknown>(this.key, this.marker, { status: 'released' }, 1);
        return;
      } catch {
        if (attempt === 2) console.error('[agentgate] checkout lease release failed. Waiting for short expiry.');
      }
    }
  }
}
