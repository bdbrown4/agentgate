// ── Registry ─────────────────────────────────────────────────────────
//
// One live set per surface (tools, resources, prompts, A2A skills). Sources
// register into it at any time: the config at startup, plugins and handlers
// afterwards. Surfaces read from it per request, never from a snapshot.

/** A duplicate registration. Loud on purpose: silently shadowing a tool is a security bug. */
export class RegistryConflictError extends Error {
  readonly key: string;
  readonly existingOwner: string;
  readonly newOwner: string;

  constructor(key: string, existingOwner: string, newOwner: string) {
    super(
      `"${key}" is already registered by "${existingOwner}"; "${newOwner}" cannot register it again. ` +
        `Rename it, or opt into a namespace prefix.`,
    );
    this.name = 'RegistryConflictError';
    this.key = key;
    this.existingOwner = existingOwner;
    this.newOwner = newOwner;
  }
}

/**
 * A read-only view of a live registry: what handlers, plugins and hosts see.
 * Registration stays behind the owning surface so ownership is always recorded.
 */
export interface ToolProvider<T> {
  /** Bumped on every change, so listChanged notifications can follow it. */
  readonly revision: number;
  get(key: string): T | undefined;
  has(key: string): boolean;
  /** Every entry, in registration order. */
  list(): T[];
  /** Who registered an entry (for error messages and audits). */
  ownerOf(key: string): string | undefined;
}

export class Registry<T> implements ToolProvider<T> {
  private items = new Map<string, T>();
  private owners = new Map<string, string>();
  private revisionCounter = 0;
  private readonly keyOf: (item: T) => string;
  private readonly validate?: (item: T) => void;

  /** `keyOf` picks the unique key of an entry (a tool's name, a resource's uri). */
  constructor(keyOf: (item: T) => string, validate?: (item: T) => void) {
    this.keyOf = keyOf;
    this.validate = validate;
  }

  /** Bumped on every change, so listChanged notifications can follow it later. */
  get revision(): number {
    return this.revisionCounter;
  }

  get size(): number {
    return this.items.size;
  }

  /** Add an entry. Throws RegistryConflictError when the key is taken, and whatever the registry's validator throws for an invalid entry. */
  register(item: T, owner = 'gateway'): T {
    this.validate?.(item);
    const key = this.keyOf(item);
    const existing = this.owners.get(key);
    if (existing !== undefined) throw new RegistryConflictError(key, existing, owner);
    this.items.set(key, item);
    this.owners.set(key, owner);
    this.revisionCounter += 1;
    return item;
  }

  get(key: string): T | undefined {
    return this.items.get(key);
  }

  has(key: string): boolean {
    return this.items.has(key);
  }

  /** Every entry, in registration order. */
  list(): T[] {
    return [...this.items.values()];
  }

  /** Who registered an entry (for error messages and audits). */
  ownerOf(key: string): string | undefined {
    return this.owners.get(key);
  }
}
