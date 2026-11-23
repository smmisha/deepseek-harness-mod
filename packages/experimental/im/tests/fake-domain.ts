/** In-memory storage-domain facility for the IM Host specs. */
import type { DomainGlobal, KvTable } from '@deepseek-ai/dsh-storage-domain'

/** One in-memory table. */
export class MemoryTable<K extends string, V> implements KvTable<K, V> {
  readonly rows = new Map<K, V>()
  get(key: K): V | undefined { return this.rows.get(key) }
  entries(): IterableIterator<[K, V]> { return this.rows.entries() }
  keys(): IterableIterator<K> { return this.rows.keys() }
  get size(): number { return this.rows.size }
  async put(key: K, value: V): Promise<void> { this.rows.set(key, value) }
  async delete(key: K): Promise<boolean> { return this.rows.delete(key) }
  async deleteMany(keys: readonly K[]): Promise<number> {
    let removed = 0
    for (const key of keys) if (this.rows.delete(key)) removed += 1
    return removed
  }
  async update(key: K, fn: (current: V) => V): Promise<V> {
    const current = this.rows.get(key)
    if (current === undefined) throw new Error(`missing-key: ${key}`)
    const next = fn(current)
    this.rows.set(key, next)
    return next
  }
}

/** One in-memory global. */
export class MemoryGlobal<G> implements DomainGlobal<G> {
  constructor(public value: G) {}
  get(): G { return this.value }
  async set(value: G): Promise<void> { this.value = value }
}

/** One opened fake domain over named tables. */
export interface FakeDomain {
  readonly tables: Map<string, MemoryTable<string, unknown>>
  readonly global: MemoryGlobal<unknown>
  readonly closes: number
}

/**
 * Build one fake storage-domain facility.
 * @param initialGlobal - value the settings global starts at.
 * @returns the facility and the domain state it creates.
 */
export function fakeStorageDomain(initialGlobal: unknown = {}, gate?: Promise<void>): {
  readonly facility: { open: (spec: unknown) => Promise<unknown> }
  readonly domains: FakeDomain[]
  readonly tables: (name: string) => MemoryTable<string, unknown>
} {
  const domain: FakeDomain = { tables: new Map(), global: new MemoryGlobal(initialGlobal), closes: 0 }
  const domains: FakeDomain[] = [domain]
  const table = (name: string): MemoryTable<string, unknown> => {
    let found = domain.tables.get(name)
    if (found === undefined) {
      found = new MemoryTable<string, unknown>()
      domain.tables.set(name, found)
    }
    return found
  }
  for (const name of ['connections', 'senders', 'chats', 'cursors']) table(name)
  return {
    facility: {
      async open() {
        if (gate !== undefined) await gate
        return {
          table,
          get global() { return domain.global },
          async close() { (domain as { closes: number }).closes += 1 },
        }
      },
    },
    domains,
    tables: table,
  }
}
