// One OpenCode process per computer talks to the manager. Every process using
// the same OpenCode data folder shares the enrollment, so two connected at
// once would keep replacing each other's control socket. The process holding
// this lock connects; the others wait and take over when it stops.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { enrollmentDirectory } from './enrollment.js'

/** How often the holder refreshes the lock and the others try to take it. */
export const LOCK_REFRESH_MS = 15_000
/** A lock not refreshed for this long is abandoned. */
export const LOCK_STALE_MS = 45_000

type Holder = { owner: string; pid: number; at: number }

function alive(pid: number): boolean {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Owners in this process that hold or may still take their lock. A lock stamped
 * with this process's pid but an owner not in here was left by a plugin copy
 * that stopped (OpenCode reloaded the location): it is free at once, instead
 * of keeping the computer offline until it goes stale.
 */
const LIVE_OWNERS: Set<string> = ((globalThis as Record<symbol, unknown>)[
  Symbol.for('osbplugin.lockOwners')
] ??= new Set<string>()) as Set<string>

export class ConnectionLock {
  readonly owner = randomUUID()
  private held = false

  constructor(
    readonly file: string,
    private readonly now: () => number = Date.now,
  ) {}

  static for(key: string): ConnectionLock {
    return new ConnectionLock(join(enrollmentDirectory(), `connection-${key}.lock`))
  }

  get owned(): boolean {
    return this.held
  }

  private stamp(): string {
    return JSON.stringify({ owner: this.owner, pid: process.pid, at: this.now() } satisfies Holder)
  }

  /** The current holder; `null` for a missing file, `undefined` for an unreadable one. */
  private async holder(): Promise<Holder | null | undefined> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    try {
      const value = JSON.parse(raw) as Partial<Holder>
      return typeof value.owner === 'string' &&
        Number.isSafeInteger(value.pid) &&
        Number.isFinite(value.at)
        ? (value as Holder)
        : undefined
    } catch {
      return undefined
    }
  }

  private async temporary(): Promise<string> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    const file = `${this.file}.${this.owner}.${Date.now()}.tmp`
    await writeFile(file, this.stamp(), { mode: 0o600 })
    return file
  }

  /** Writes a fresh stamp in one step, replacing whatever is there. */
  private async replace(): Promise<void> {
    await rename(await this.temporary(), this.file)
  }

  /** Takes the lock if it is free or abandoned. */
  async acquire(attempts = 3): Promise<boolean> {
    if (this.held) return this.refresh()
    LIVE_OWNERS.add(this.owner)
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    try {
      // Exclusive create; a reader that catches it half-written sees a fresh, unreadable lock and waits.
      await writeFile(this.file, this.stamp(), { flag: 'wx', mode: 0o600 })
      this.held = true
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const holder = await this.holder()
    // Released between the create and the read.
    if (holder === null) return attempts > 1 ? this.acquire(attempts - 1) : false
    if (holder?.owner === this.owner) {
      this.held = true
      await this.replace()
      return true
    }
    const abandoned =
      holder === undefined
        ? this.now() - (await stat(this.file)).mtimeMs > LOCK_STALE_MS
        : !alive(holder.pid) ||
          this.now() - holder.at > LOCK_STALE_MS ||
          (holder.pid === process.pid && !LIVE_OWNERS.has(holder.owner))
    if (!abandoned) return false
    await this.replace()
    // Two processes may take an abandoned lock at once; the last write wins.
    await delay(250)
    this.held = (await this.holder())?.owner === this.owner
    return this.held
  }

  /** Keeps the lock fresh. Returns false when another process took it. */
  async refresh(): Promise<boolean> {
    if (!this.held) return false
    const holder = await this.holder()
    if (holder && holder.owner !== this.owner) {
      this.held = false
      return false
    }
    await this.replace()
    return true
  }

  async release(): Promise<void> {
    // At once, so a copy starting meanwhile in this process may take over.
    LIVE_OWNERS.delete(this.owner)
    if (!this.held) return
    this.held = false
    const holder = await this.holder().catch(() => undefined)
    if (holder?.owner === this.owner) await rm(this.file, { force: true })
  }
}
