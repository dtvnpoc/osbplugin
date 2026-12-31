// Live session events for the manager (see osbmanager docs/events.md).
//
// The plugin reads its own OpenCode event stream (`GET /api/event`) and sends:
// - a coalesced status feed on the control socket, always on;
// - the full event stream for watched sessions on a second socket that the
//   manager asks for only while someone views a session.

import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'
import { ownServer } from './sync-auth.js'
import { Channel, COMPRESSION_HEADER, MAX_MESSAGE_BYTES, supportedCodecs } from './compression.js'

export type LocalEvent = {
  id?: string
  type: string
  created?: number
  location?: { directory?: string }
  durable?: { seq?: number }
  data?: Record<string, unknown>
}

const STATUS_TYPES = [
  'session.status',
  'session.idle',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.created',
  'session.renamed',
  'session.updated',
  'session.deleted',
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.inbox.cancelled',
]

const EVENT_TYPES = [
  ...STATUS_TYPES,
  'session.agent.selected',
  'session.model.selected',
  'session.moved',
  'session.usage.updated',
  'session.inbox.delivery.changed',
  'session.synthetic',
  'session.skill.activated',
  'session.shell.started',
  'session.shell.ended',
  'session.step.started',
  'session.step.ended',
  'session.step.failed',
  'session.text.started',
  'session.text.delta',
  'session.text.ended',
  'session.reasoning.started',
  'session.reasoning.delta',
  'session.reasoning.ended',
  'session.tool.input.started',
  'session.tool.input.delta',
  'session.tool.input.ended',
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
  'session.retry.scheduled',
  'session.compaction.started',
  'session.compaction.ended',
  'session.compaction.failed',
  'session.asset.added',
  'session.asset.updated',
  'session.asset.removed',
  'session.revert.staged',
  'session.revert.cleared',
  'session.revert.committed',
  'filesystem.changed',
  'vcs.branch.updated',
  'mcp.status.changed',
]

/* ---------- SSE ---------- */

/** Splits an SSE byte stream into JSON events; tolerant of any chunk boundaries. */
export class SseParser {
  private buffer = ''
  private data: string[] = []
  private size = 0
  private discard = false

  constructor(private readonly onGap = () => {}) {}

  push(chunk: string, onEvent: (event: LocalEvent) => void): void {
    this.buffer += chunk
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '')
      this.buffer = this.buffer.slice(newline + 1)
      if (line === '') {
        if (!this.discard && this.data.length) {
          try {
            const value = JSON.parse(this.data.join('\n'))
            if (value && typeof value === 'object' && typeof value.type === 'string')
              onEvent(value as LocalEvent)
          } catch {
            // Ignore malformed events; the stream itself stays usable.
          }
        }
        this.discard = false
        this.size = 0
        this.data = []
      } else if (!this.discard && line.startsWith('data:')) {
        const data = line.slice(5).replace(/^ /, '')
        this.size += Buffer.byteLength(data) + 1
        if (this.size <= MAX_MESSAGE_BYTES) this.data.push(data)
        else this.drop()
      }
      // Comments (": heartbeat"), ids and retry hints are not needed.
    }
    if (this.buffer.length > MAX_MESSAGE_BYTES) {
      // Retain a marker so a newline ending the oversized line is not
      // mistaken for the empty line ending the event.
      this.buffer = ':'
      this.drop()
    }
  }

  private drop(): void {
    this.data = []
    if (!this.discard) this.onGap()
    this.discard = true
  }
}

/**
 * The types this OpenCode accepts, asked one by one: a version without one of
 * them (2.7 dropped `session.updated`) rejects the whole stream with a 400
 * whose list of valid types is cut short.
 */
async function acceptedTypes(origin: string, password: string, types: string[], signal: AbortSignal): Promise<string[]> {
  const checks = await Promise.all(
    types.map(async (type) => {
      const abort = new AbortController()
      const stop = () => abort.abort()
      signal.addEventListener('abort', stop, { once: true })
      try {
        const response = await fetch(`${origin}/api/event?types=${encodeURIComponent(type)}`, {
          headers: {
            Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
            Accept: 'text/event-stream',
          },
          redirect: 'error',
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
        })
        return response.status === 400 ? null : type
      } catch {
        return type
      } finally {
        signal.removeEventListener('abort', stop)
        abort.abort()
      }
    }),
  )
  return checks.filter((type): type is string => type !== null)
}

/**
 * Follows the local event stream until `signal` aborts, reconnecting with
 * backoff. `onOpen` runs on every (re)connect, so callers can resync.
 */
export async function followLocal(
  types: string[],
  onEvent: (event: LocalEvent) => void,
  signal: AbortSignal,
  onOpen: (reconnected: boolean) => void = () => {},
  server: () => Promise<{ origin: string; password: string }> = ownServer,
  onGap?: () => void,
): Promise<void> {
  let delay = 500
  let opened = false
  let wanted = types
  let probed = false
  while (!signal.aborted) {
    try {
      const { origin, password } = await server()
      const query = new URLSearchParams(wanted.map((type) => ['types', type]))
      const response = await fetch(`${origin}/api/event?${query}`, {
        headers: {
          Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
          Accept: 'text/event-stream',
        },
        redirect: 'error',
        signal,
      })
      if (response.status === 400 && !probed) {
        probed = true
        await response.body?.cancel().catch(() => undefined)
        const kept = await acceptedTypes(origin, password, wanted, signal)
        if (kept.length && kept.length < wanted.length) {
          wanted = kept
          continue
        }
      }
      if (!response.ok || !response.body) throw new Error(`event stream ${response.status}`)
      onOpen(opened)
      opened = true
      const connectedAt = Date.now()
      const parser = new SseParser(onGap)
      const decoder = new TextDecoder()
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        parser.push(decoder.decode(chunk, { stream: true }), onEvent)
        if (Date.now() - connectedAt > 10_000) delay = 500
      }
    } catch {
      if (signal.aborted) return
    }
    await sleep(delay, undefined, { signal }).catch(() => undefined)
    delay = Math.min(delay * 2, 15_000)
  }
}

/* ---------- status feed ---------- */

export type SessionStatus = {
  id: string
  directory?: string
  title?: string
  /** The parent session when this one is a subagent; lets the manager tell when a whole tree is done. */
  parent?: string
  state: 'busy' | 'idle' | 'failed' | 'interrupted'
  pending: { permissions: number; forms: number; inbox: number }
  /** Requests ever asked here; a new one shows even when an answer and a new ask share a flush. */
  asked?: { permissions: number; forms: number }
  updated: number
}

type StatusFrame = {
  type: 'status'
  full?: true
  sessions: SessionStatus[]
  removed: string[]
}

type Snapshot = {
  active: Record<string, unknown>
  permissions: { id: string; sessionID: string }[]
  forms: { id: string; sessionID: string }[]
}

const sessionOf = (event: LocalEvent): string | undefined => {
  const data = event.data ?? {}
  const direct = data.sessionID
  if (typeof direct === 'string') return direct
  const form = data.form as { sessionID?: unknown } | undefined
  return typeof form?.sessionID === 'string' ? form.sessionID : undefined
}

/** Latest state per session, flushed at most every `interval` ms. */
export class StatusFeed {
  private sessions = new Map<string, SessionStatus>()
  private permissions = new Map<string, Set<string>>()
  private forms = new Map<string, Set<string>>()
  private dirty = new Set<string>()
  private removed = new Set<string>()
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly send: (frame: StatusFrame) => void,
    private readonly interval = 250,
    /** Finds the parent of a session first seen without its `session.created` event. */
    private readonly parentOf?: (id: string) => Promise<string | undefined>,
  ) {}

  private entry(id: string, lookup = true): SessionStatus {
    let session = this.sessions.get(id)
    if (!session) {
      session = { id, state: 'idle', pending: { permissions: 0, forms: 0, inbox: 0 }, updated: 0 }
      this.sessions.set(id, session)
      if (lookup) this.lookupParent(session)
    }
    return session
  }

  private lookupParent(session: SessionStatus): void {
    if (!this.parentOf) return
    void this.parentOf(session.id)
      .then((parent) => {
        if (!parent || this.sessions.get(session.id) !== session || session.parent === parent) return
        session.parent = parent
        this.dirty.add(session.id)
        this.schedule()
      })
      .catch(() => undefined)
  }

  /** Replaces everything with a fresh snapshot and sends it in full. */
  reset(snapshot: Snapshot): void {
    this.sessions.clear()
    this.permissions.clear()
    this.forms.clear()
    this.dirty.clear()
    this.removed.clear()
    for (const id of Object.keys(snapshot.active)) this.entry(id).state = 'busy'
    for (const p of snapshot.permissions) this.track(this.permissions, p.sessionID, p.id, true)
    for (const f of snapshot.forms) this.track(this.forms, f.sessionID, f.id, true)
    const now = Date.now()
    for (const session of this.sessions.values()) session.updated = now
    this.send({ type: 'status', full: true, sessions: [...this.sessions.values()], removed: [] })
  }

  private track(map: Map<string, Set<string>>, session: string, id: string, add: boolean) {
    let set = map.get(session)
    if (!set) map.set(session, (set = new Set()))
    if (add) set.add(id)
    else set.delete(id)
    const entry = this.entry(session)
    entry.pending.permissions = this.permissions.get(session)?.size ?? 0
    entry.pending.forms = this.forms.get(session)?.size ?? 0
  }

  private ask(session: SessionStatus, kind: 'permissions' | 'forms'): void {
    session.asked ??= { permissions: 0, forms: 0 }
    session.asked[kind] += 1
  }

  apply(event: LocalEvent): void {
    const id = sessionOf(event)
    if (!id) return
    const data = event.data ?? {}
    if (event.type === 'session.updated') {
      // Only a title change (e.g. the automatic title) of a session already known.
      const session = this.sessions.get(id)
      const title = (data.info as { title?: unknown } | undefined)?.title
      if (session && typeof title === 'string' && title && title !== session.title) {
        session.title = title
        this.dirty.add(id)
        this.schedule()
      }
      return
    }
    if (event.type === 'session.deleted') {
      this.sessions.delete(id)
      this.permissions.delete(id)
      this.forms.delete(id)
      this.dirty.delete(id)
      this.removed.add(id)
      this.schedule()
      return
    }
    const session = this.entry(id, event.type !== 'session.created')
    this.removed.delete(id)
    const wasBusy = session.state === 'busy'
    switch (event.type) {
      case 'session.execution.started':
        session.state = 'busy'
        break
      case 'session.status': {
        const status = (data.status as { type?: string } | undefined)?.type
        if (status === 'busy' || status === 'retry') session.state = 'busy'
        else if (status === 'idle' && session.state === 'busy') session.state = 'idle'
        break
      }
      case 'session.idle':
      case 'session.execution.succeeded':
        session.state = 'idle'
        break
      case 'session.execution.failed':
        session.state = 'failed'
        break
      case 'session.execution.interrupted':
        session.state = 'interrupted'
        break
      case 'session.created': {
        const location = data.location as { directory?: unknown } | undefined
        if (typeof location?.directory === 'string') session.directory = location.directory
        if (typeof data.title === 'string') session.title = data.title
        if (typeof data.parentID === 'string') session.parent = data.parentID
        break
      }
      case 'session.renamed':
        if (typeof data.title === 'string') session.title = data.title
        break
      case 'permission.asked':
        if (typeof data.id === 'string') {
          this.track(this.permissions, id, data.id, true)
          this.ask(session, 'permissions')
        }
        break
      case 'permission.replied':
        if (typeof data.requestID === 'string')
          this.track(this.permissions, id, data.requestID, false)
        break
      case 'form.created': {
        const form = data.form as { id?: unknown } | undefined
        if (typeof form?.id === 'string') {
          this.track(this.forms, id, form.id, true)
          this.ask(session, 'forms')
        }
        break
      }
      case 'form.replied':
      case 'form.cancelled':
        if (typeof data.id === 'string') this.track(this.forms, id, data.id, false)
        break
      case 'session.inbox.enqueued':
        session.pending.inbox += 1
        break
      case 'session.inbox.delivered':
      case 'session.inbox.cancelled':
        session.pending.inbox = Math.max(0, session.pending.inbox - 1)
        break
      default:
        return
    }
    session.updated = event.created ?? Date.now()
    this.dirty.add(id)
    // A run that starts and ends within one flush would never look busy to the
    // manager (no "done" for short replies): the start goes out at once.
    if (!wasBusy && session.state === 'busy') this.flush()
    else this.schedule()
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => this.flush(), this.interval)
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.dirty.size && !this.removed.size) return
    // Copies: the frame may be read after later events change the live entries.
    const sessions = [...this.dirty]
      .map((id) => this.sessions.get(id))
      .filter((s): s is SessionStatus => !!s)
      .map((s) => structuredClone(s))
    this.dirty.clear()
    const removed = [...this.removed]
    this.removed.clear()
    this.send({ type: 'status', sessions, removed })
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}

/** Reads what is pending right now from the local OpenCode server. */
export async function loadSnapshot(get: <T>(path: string) => Promise<T>): Promise<Snapshot> {
  const [active, permissions, forms] = await Promise.all([
    get<{ data: Record<string, unknown> }>('/api/session/active'),
    get<{ data: { id: string; sessionID: string }[] }>('/api/permission/request').catch(() => ({
      data: [],
    })),
    get<{ data: { id: string; sessionID: string }[] }>('/api/form').catch(() => ({ data: [] })),
  ])
  return { active: active.data ?? {}, permissions: permissions.data ?? [], forms: forms.data ?? [] }
}

/* ---------- events forwarder ---------- */

const FLUSH_MS = 75
const FLUSH_BYTES = 256 * 1024
const MAX_BUFFER_BYTES = 4 * 1024 * 1024

/** Batches watched events into `{type:"events"}` frames with a running seq. */
export class EventBatcher {
  private batch: unknown[] = []
  private bytes = 0
  private needsGap = false
  private seq = 0
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly send: (frame: unknown) => void,
    /** Bytes the socket has not written yet; used for backpressure. */
    private readonly pending: () => number = () => 0,
  ) {}

  watched = new Set<string>()
  directories = new Set<string>()

  matches(event: LocalEvent): boolean {
    const session = sessionOf(event)
    if (session) return this.watched.has(session)
    const directory = event.location?.directory
    return !!directory && this.directories.has(directory)
  }

  add(event: LocalEvent): void {
    if (!this.matches(event)) return
    const entry = { ...event, seq: ++this.seq }
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1
    if (this.pending() + this.bytes + size > MAX_BUFFER_BYTES) {
      this.batch = []
      this.bytes = 0
      this.gap()
      return
    }
    if (size > FLUSH_BYTES - 32) {
      this.gap()
      return
    }
    if (this.needsGap || this.bytes + size > FLUSH_BYTES - 32) this.flush()
    this.batch.push(entry)
    this.bytes += size
    this.schedule()
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => this.flush(), FLUSH_MS)
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.pending() >= MAX_BUFFER_BYTES) {
      if (this.batch.length) this.needsGap = true
      this.batch = []
      this.bytes = 0
      if (this.needsGap) this.schedule()
      return
    }
    if (this.batch.length) {
      const events = this.batch
      this.batch = []
      this.bytes = 0
      this.send({ type: 'events', events })
    }
    if (this.needsGap) {
      this.needsGap = false
      this.send({ type: 'gap' })
    }
  }

  gap(): void {
    this.needsGap = true
    this.schedule()
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.batch = []
    this.bytes = 0
    this.needsGap = false
  }
}

/**
 * The on-demand events socket. `watch()` opens or updates it; an empty set
 * closes it. Failures here never touch the control socket.
 */
export class EventsSocket {
  private socket: WebSocket | null = null
  private watchRevision = 0
  private abort: AbortController | null = null
  private batcher: EventBatcher | null = null

  constructor(
    private readonly url: string,
    private readonly headers: () => Record<string, string>,
    private readonly directory: (session: string) => Promise<string | undefined>,
  ) {}

  async watch(sessions: string[], ticket: string | undefined): Promise<void> {
    const revision = ++this.watchRevision
    if (!sessions.length) return this.stopSocket()
    const watched = new Set(sessions.slice(0, 20))
    // Start listening to session events without waiting on directory lookup.
    // Only directory-scoped auxiliary events need this data.
    if (ticket) this.startSocket(ticket)
    const batcher = this.batcher
    if (!batcher) return
    batcher.watched = watched
    batcher.directories = new Set()
    const locations = await Promise.all(
      [...watched].map((id) => this.directory(id).catch(() => undefined)),
    )
    if (revision === this.watchRevision && batcher === this.batcher) {
      batcher.directories = new Set(locations.filter((dir): dir is string => !!dir))
    }
  }

  private startSocket(ticket: string): void {
    this.stopSocket()
    const codecs = supportedCodecs()
    const socket = new WebSocket(this.url, {
      headers: {
        ...this.headers(),
        'x-osb-ticket': ticket,
        [COMPRESSION_HEADER]: codecs.join(', '),
      },
      maxPayload: MAX_MESSAGE_BYTES,
      handshakeTimeout: 15_000,
    })
    const channel = new Channel(socket, codecs)
    const abort = new AbortController()
    const batcher = new EventBatcher(
      (frame) => channel.send(frame),
      () => channel.pendingBytes,
    )
    this.socket = socket
    this.abort = abort
    this.batcher = batcher
    socket.on('upgrade', (response) => channel.accept(response.headers[COMPRESSION_HEADER]))
    socket.on('open', () => {
      void followLocal(
        EVENT_TYPES,
        (event) => batcher.add(event),
        abort.signal,
        () => batcher.gap(),
        ownServer,
        () => batcher.gap(),
      )
    })
    socket.on('close', () => {
      if (this.socket === socket) this.close()
    })
    socket.on('error', () => undefined)
    // Ignore anything the manager sends on this socket.
    socket.on('message', () => undefined)
  }

  close(): void {
    ++this.watchRevision
    this.stopSocket()
  }

  private stopSocket(): void {
    this.abort?.abort()
    this.batcher?.stop()
    const socket = this.socket
    this.socket = null
    this.abort = null
    this.batcher = null
    if (socket && socket.readyState <= WebSocket.OPEN) socket.close(1000)
  }
}

export { STATUS_TYPES, EVENT_TYPES }
