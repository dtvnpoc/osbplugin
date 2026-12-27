// Moves whole session exports through the manager in pieces, so a session of any
// size can be downloaded, uploaded or moved to another computer. One socket
// message holds at most 2 MiB; each piece is CHUNK bytes, sent as base64.
//
// export: OpenCode's own /export is read once and kept here; the manager reads
// it piece by piece. write + import: pieces are put together here, then posted
// to OpenCode's own /import with the target folder.
import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { ownServer } from './sync-auth.js'

export const CHUNK = 768 * 1024
/** Largest export kept in memory (a session with thousands of turns stays well under). */
export const MAX_TRANSFER = 256 * 1024 * 1024
/** Exports and uploads kept at the same time; the oldest goes first. */
const MAX_OPEN = 4
/** An unfinished transfer is dropped after this long without a read or write. */
const IDLE_MS = 10 * 60_000

type Params = Record<string, unknown>
type Open = { kind: 'export' | 'upload'; parts: Buffer[]; size: number; touched: number; data?: Buffer }

const open = new Map<string, Open>()

function sweep(now = Date.now()) {
  for (const [id, item] of open) if (now - item.touched > IDLE_MS) open.delete(id)
  while (open.size >= MAX_OPEN) open.delete(open.keys().next().value!)
}

function text(params: Params, key: string, max: number): string {
  const value = params[key]
  if (typeof value !== 'string' || !value || value.length > max) throw new Error(`Invalid ${key}`)
  return value
}

function offset(params: Params): number {
  const value = params.offset
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid offset')
  return value
}

function find(params: Params, kind: Open['kind']): [string, Open] {
  const id = text(params, 'transferID', 64)
  const item = open.get(id)
  if (!item || item.kind !== kind) throw new Error('This transfer expired. Start again.')
  item.touched = Date.now()
  return [id, item]
}

async function local(path: string, init: RequestInit = {}) {
  const { origin, password } = await ownServer()
  return fetch(origin + path, {
    ...init,
    headers: {
      Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(110_000),
  })
}

/** Reads the whole body, refusing anything over MAX_TRANSFER. */
async function readCapped(response: Response): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > MAX_TRANSFER) throw new Error('This session is larger than 256 MiB.')
  const parts: Buffer[] = []
  let size = 0
  const reader = response.body?.getReader()
  for (;;) {
    if (!reader) break
    const { done, value: chunk } = await reader.read()
    if (done) break
    size += chunk.length
    if (size > MAX_TRANSFER) {
      await reader.cancel()
      throw new Error('This session is larger than 256 MiB.')
    }
    parts.push(Buffer.from(chunk))
  }
  return Buffer.concat(parts, size)
}

export const transferHandlers: Record<string, (ctx: unknown, params: Params) => Promise<unknown>> = {
  /** Exports a session with OpenCode's own exporter. Returns its size; read it with transfer.read. */
  async 'transfer.export'(_ctx, params) {
    const sessionID = text(params, 'sessionID', 256)
    const response = await local(`/api/experimental/session/${encodeURIComponent(sessionID)}/export`)
    if (response.status === 404) throw new Error('The session no longer exists on this computer.')
    if (!response.ok) throw new Error(`OpenCode could not export the session (HTTP ${response.status}).`)
    const data = await readCapped(response)
    sweep()
    const transferID = randomBytes(16).toString('hex')
    open.set(transferID, { kind: 'export', parts: [], size: data.length, touched: Date.now(), data })
    return { transferID, size: data.length, chunk: CHUNK }
  },

  /** One piece of an export, base64. The last read frees it. */
  async 'transfer.read'(_ctx, params) {
    const [id, item] = find(params, 'export')
    const at = offset(params)
    const data = item.data!
    if (at > data.length) throw new Error('Invalid offset')
    const piece = data.subarray(at, at + CHUNK)
    const done = at + piece.length >= data.length
    if (done) open.delete(id)
    return { data: piece.toString('base64'), done }
  },

  /** Appends one base64 piece of an upload, in order. Without transferID it starts a new upload. */
  async 'transfer.write'(_ctx, params) {
    let id: string
    let item: Open
    if (params.transferID === undefined) {
      if (offset(params) !== 0) throw new Error('Invalid offset')
      sweep()
      id = randomBytes(16).toString('hex')
      item = { kind: 'upload', parts: [], size: 0, touched: Date.now() }
      open.set(id, item)
    } else [id, item] = find(params, 'upload')
    if (offset(params) !== item.size) throw new Error('Pieces arrived out of order. Start again.')
    const piece = Buffer.from(text(params, 'data', Math.ceil((CHUNK * 4) / 3) + 4), 'base64')
    if (!piece.length || piece.length > CHUNK) throw new Error('Invalid data')
    if (item.size + piece.length > MAX_TRANSFER) {
      open.delete(id)
      throw new Error('This session is larger than 256 MiB.')
    }
    item.parts.push(piece)
    item.size += piece.length
    return { transferID: id, size: item.size }
  },

  /** Imports an uploaded export into `directory` with OpenCode's own importer. */
  async 'transfer.import'(_ctx, params) {
    const [id, item] = find(params, 'upload')
    const directory = text(params, 'directory', 4096)
    if (!isAbsolute(directory)) throw new Error('Expected an absolute directory')
    open.delete(id)
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.concat(item.parts, item.size).toString('utf8'))
    } catch {
      throw new Error('The file is not valid JSON.')
    }
    const root = parsed as Record<string, any> | null
    // OpenCode's export, its { data } envelope, or the older { session, messages } shape.
    const envelope = root && typeof root.data === 'object' && root.data && !Array.isArray(root.data) ? root.data : root
    const info = envelope?.info ?? envelope?.session
    const messages = envelope?.messages
    if (!info || typeof info.id !== 'string' || !Array.isArray(messages))
      throw new Error('Choose an OpenCode JSON export containing session info and messages.')
    const response = await local('/api/experimental/session/import', {
      method: 'POST',
      body: JSON.stringify({ info, messages, location: { directory } }),
    })
    let data: unknown
    try {
      data = await response.json()
    } catch {
      data = undefined
    }
    return { status: response.status, data }
  },
}

/** For tests. */
export function openTransfers() {
  return open.size
}
