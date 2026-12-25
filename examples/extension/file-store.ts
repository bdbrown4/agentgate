/**
 * A custom StateStore adapter backed by one JSON file - the shape an
 * extension author implements to plug their own database in.
 *
 * Single process quota example only. It has no atomic add, compareAndSet
 * or take. It cannot back approvals, OAuth or shared transactions.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { StateStore } from '../../sdks/typescript/src/state.ts';

interface Entry {
  value: unknown;
  expiresAt?: number;
}

export function createFileStore(path: string): StateStore {
  const now = () => Date.now();
  const load = (): Record<string, Entry> => {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, Entry>;
    } catch {
      return {};
    }
  };
  const save = (entries: Record<string, Entry>) => writeFileSync(path, JSON.stringify(entries));
  const live = (entries: Record<string, Entry>, key: string): Entry | undefined => {
    const entry = entries[key];
    if (entry && entry.expiresAt !== undefined && entry.expiresAt <= now()) {
      delete entries[key];
      return undefined;
    }
    return entry;
  };

  return {
    // take() above is a read-then-write without a lock, so it is not atomic.
    takeIsAtomic: false,
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const entries = load();
      return live(entries, key)?.value as T | undefined;
    },
    async set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void> {
      const entries = load();
      entries[key] = { value, expiresAt: ttlSeconds !== undefined ? now() + ttlSeconds * 1000 : undefined };
      save(entries);
    },
    async take<T = unknown>(key: string): Promise<T | undefined> {
      const entries = load();
      const entry = live(entries, key);
      delete entries[key];
      save(entries);
      return entry?.value as T | undefined;
    },
    async delete(key: string): Promise<void> {
      const entries = load();
      delete entries[key];
      save(entries);
    },
    async incr(key: string, ttlSeconds?: number): Promise<number> {
      const entries = load();
      const entry = live(entries, key);
      const next = (typeof entry?.value === 'number' ? entry.value : 0) + 1;
      entries[key] = { value: next, expiresAt: entry?.expiresAt ?? (ttlSeconds !== undefined ? now() + ttlSeconds * 1000 : undefined) };
      save(entries);
      return next;
    },
    async list(prefix = ''): Promise<string[]> {
      const entries = load();
      return Object.keys(entries).filter((key) => live(entries, key) && key.startsWith(prefix)).sort();
    },
    async clear(): Promise<void> {
      save({});
    },
  };
}
