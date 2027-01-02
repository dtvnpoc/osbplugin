// Unified-API tunnel (osbmanager docs/unified-api.md, "plugin tunnel, protocol v1").
// The manager carries HTTP requests for this computer's OpenCode server over one
// multiplexed socket. Each stream is one request: the plugin checks it against its
// own rules, adds the local password (which never leaves this computer) and streams
// the answer back with per-stream flow control.
import WebSocket, { type RawData } from 'ws'
import { ownServer } from './sync-auth.js'
import { PLUGIN_VERSION } from './version.js'

export const KIND = {
  REQUEST: 1,
  RESPONSE: 2,
  DATA: 3,
  END: 4,
  RESET: 5,
  CREDIT: 6,
  WS_TEXT: 7,
  WS_BINARY: 8,
  WS_CLOSE: 9,
} as const

export const MAX_DATA = 64 * 1024
/** DATA in flight per stream without credit, unless the manager accepts more. */
export const WINDOW = 256 * 1024
/** Accepted from, and at most sent to, a manager that names its `window`. */
export const BIG_WINDOW = 2 * 1024 * 1024
export const MAX_STREAMS = 64
export const MAX_REQUEST_BODY = 64 * 1024 * 1024
const MAX_MESSAGE = (1 << 20) + 5
const MAX_BUFFERED = 4 * 1024 * 1024
const MAX_PATH = 16 * 1024
const SILENCE_MS = 60_000

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
const REQUEST_HEADERS = new Set([
  'accept',
  'content-type',
  'x-opencode-directory',
  'x-opencode-capabilities',
  'x-opencode-ticket',
  // Desktop's live browser tunnel: a single-use ticket bound to one attachment.
  'x-opencode-browser-ticket',
  'x-opencode-browser-session',
  'x-opencode-browser-connection',
  'x-opencode-browser-protocol',
  'last-event-id',
  'if-none-match',
  'if-match',
  'if-modified-since',
  'range',
  'sec-websocket-protocol',
])
const RESPONSE_HEADERS = new Set([
  'content-type',
  'content-length',
  'etag',
  'last-modified',
  'cache-control',
  'content-disposition',
  'content-range',
  'accept-ranges',
])

export type Frame = { stream: number; kind: number; payload: Buffer }

export function encodeFrame(stream: number, kind: number, payload?: Uint8Array | string): Buffer {
  const body =
    payload === undefined
      ? Buffer.alloc(0)
      : typeof payload === 'string'
        ? Buffer.from(payload)
        : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
  const frame = Buffer.alloc(5 + body.length)
  frame.writeUInt32BE(stream >>> 0, 0)
  frame[4] = kind
  body.copy(frame, 5)
  return frame
}

export function decodeFrame(data: Buffer): Frame | undefined {
  if (data.length < 5) return undefined
  return { stream: data.readUInt32BE(0), kind: data[4], payload: data.subarray(5) }
}

const credit = (n: number) => {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(n, 0)
  return bytes
}

/** Why a request path is refused, or undefined when it may reach the local server. */
export function checkRequestPath(path: unknown): string | undefined {
  if (typeof path !== 'string' || path.length > MAX_PATH) return 'invalid_path'
  if (path.slice(0, 5).toLowerCase() !== '/api/' || /[\x00-\x20\x7f\\#]/.test(path))
    return 'invalid_path'
  const query = path.indexOf('?')
  const segments = (query === -1 ? path : path.slice(0, query)).split('/').slice(1)
  const decoded: string[] = []
  for (const [index, segment] of segments.entries()) {
    // An empty segment only as a trailing slash.
    if (!segment && index !== segments.length - 1) return 'invalid_path'
    let value: string
    try {
      value = decodeURIComponent(segment)
    } catch {
      return 'invalid_path'
    }
    // URL parsers treat %2e%2e like "..", so check the decoded form.
    if (value === '.' || value === '..' || /[/\\?#\x00-\x1f\x7f]/.test(value)) return 'invalid_path'
    decoded.push(value.toLowerCase())
  }
  if (blocked(decoded)) return 'blocked'
  return undefined
}

/** Routes the manager may never reach, whatever it asks (docs/unified-api.md, "Blocked"). */
function blocked([api, first, second]: string[]) {
  return (
    api !== 'api' ||
    first === 'pair' ||
    first === 'debug' ||
    (first === 'rpc' && !!second?.startsWith('osbplugin')) ||
    (first === 'experimental' && second === 'machine')
  )
}

/** Request headers the local server may see, from the manager's `[[name, value]]` list. */
export function filterRequestHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!Array.isArray(headers)) return out
  for (const pair of headers.slice(0, 64)) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') continue
    const name = pair[0].toLowerCase()
    const value = pair[1]
    if (!REQUEST_HEADERS.has(name) || value.length > 8192 || /[\r\n\0]/.test(value)) continue
    out[name] = value
  }
  return out
}

/** Response headers passed back to the manager. */
export function filterResponseHeaders(headers: Headers): [string, string][] {
  const out: [string, string][] = []
  // A body the HTTP client decoded no longer has the length the server sent.
  const encoded = headers.has('content-encoding')
  headers.forEach((value, key) => {
    const name = key.toLowerCase()
    if (name === 'content-length' && encoded) return
    if (RESPONSE_HEADERS.has(name) || name.startsWith('x-opencode-')) out.push([name, value])
  })
  return out
}

/** Largest WebSocket message carried in one frame. */
export const MAX_WS_MESSAGE = MAX_MESSAGE - 5

/** A close code `ws` lets an endpoint send, or undefined for "no code" (1005). */
export function sendableCloseCode(code: number): number | undefined {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : undefined
}

export function closePayload(code: number, reason: string): Buffer {
  const text = Buffer.from(reason).subarray(0, 123)
  const out = Buffer.alloc(2 + text.length)
  out.writeUInt16BE(code & 0xffff, 0)
  text.copy(out, 2)
  return out
}

type Socket = {
  local: WebSocket | undefined
  open: boolean
  /** Messages from the manager not yet passed to the local socket. */
  inbound: number
  closing: boolean
}

type Stream = {
  abort: AbortController
  done: boolean
  socket: Socket | undefined
  /** Response bytes sent and not yet credited by the manager. */
  outstanding: number
  wake: (() => void) | undefined
  body:
    | {
        queue: Buffer[]
        queued: number
        received: number
        ended: boolean
        /** The local request stopped reading; the rest is credited and dropped. */
        cancelled: boolean
        wake: (() => void) | undefined
      }
    | undefined
}

type RequestFrame = {
  method: string
  path: string
  headers: Record<string, string>
  body: boolean
  upgrade: boolean
}

export function parseRequest(payload: Buffer): RequestFrame | string {
  let value: Record<string, unknown>
  try {
    value = JSON.parse(payload.toString('utf8'))
  } catch {
    return 'invalid_request'
  }
  if (!value || typeof value !== 'object') return 'invalid_request'
  if (typeof value.method !== 'string' || !METHODS.has(value.method)) return 'invalid_method'
  const refused = checkRequestPath(value.path)
  if (refused) return refused
  const body = value.body === true
  if (body && (value.method === 'GET' || value.method === 'HEAD')) return 'invalid_request'
  // A WebSocket: a GET without a body, as browsers send it.
  const upgrade = value.upgrade === true
  if (upgrade && (value.method !== 'GET' || body)) return 'invalid_request'
  return {
    method: value.method,
    path: value.path as string,
    headers: filterRequestHeaders(value.headers),
    body,
    upgrade,
  }
}

/** Opens the tunnel the manager asked for with `{type: "tunnel.open", ticket}`. */
export function attachTunnel(
  url: string,
  bearer: string,
  frame: Record<string, unknown>,
  signal: AbortSignal,
): void {
  const { ticket } = frame
  const dataWindow =
    typeof frame.window === 'number' && frame.window >= WINDOW
      ? Math.min(Math.floor(frame.window), BIG_WINDOW)
      : WINDOW
  if (typeof ticket !== 'string' || !/^[a-f0-9]{64}$/i.test(ticket) || signal.aborted) return

  const relay = new WebSocket(url, {
    headers: {
      Authorization: `Bearer ${bearer}`,
      'x-osb-ticket': ticket,
      'x-osb-plugin': PLUGIN_VERSION,
      'x-osb-tunnel-window': String(dataWindow),
    },
    handshakeTimeout: 10_000,
    maxPayload: MAX_MESSAGE,
  })
  const streams = new Map<number, Stream>()
  let local: Promise<{ origin: string; password: string }> | undefined
  let seen = Date.now()

  const terminate = () => relay.terminate()
  signal.addEventListener('abort', terminate, { once: true })
  const silence = setInterval(() => {
    if (Date.now() - seen > SILENCE_MS) relay.terminate()
  }, 15_000)
  silence.unref?.()

  function send(stream: number, kind: number, payload?: Uint8Array | string) {
    if (relay.readyState === WebSocket.OPEN) relay.send(encodeFrame(stream, kind, payload))
  }

  function finish(id: number, reason?: string) {
    const stream = streams.get(id)
    if (!stream) return
    streams.delete(id)
    stream.done = true
    stream.abort.abort()
    stream.wake?.()
    stream.body?.wake?.()
    if (stream.socket) {
      stream.socket.closing = true
      stream.socket.local?.terminate()
    }
    if (reason !== undefined) send(id, KIND.RESET, reason.slice(0, 200))
  }

  relay.on('error', () => undefined)
  relay.on('ping', () => (seen = Date.now()))
  relay.on('close', () => {
    clearInterval(silence)
    signal.removeEventListener('abort', terminate)
    for (const id of [...streams.keys()]) finish(id)
  })
  relay.on('message', (data: RawData, binary) => {
    seen = Date.now()
    if (!binary || !Buffer.isBuffer(data)) return
    const frame = decodeFrame(data)
    if (!frame) return
    const { stream: id, kind, payload } = frame
    const stream = streams.get(id)
    if (kind === KIND.REQUEST) {
      if (stream || id === 0) return finish(id, 'protocol')
      const request = parseRequest(payload)
      if (typeof request === 'string') return send(id, KIND.RESET, request)
      if (streams.size >= MAX_STREAMS) return send(id, KIND.RESET, 'busy')
      const entry: Stream = {
        abort: new AbortController(),
        done: false,
        socket: request.upgrade
          ? { local: undefined, open: false, inbound: 0, closing: false }
          : undefined,
        outstanding: 0,
        wake: undefined,
        body: request.body
          ? { queue: [], queued: 0, received: 0, ended: false, cancelled: false, wake: undefined }
          : undefined,
      }
      streams.set(id, entry)
      const work = request.upgrade ? openSocket(id, entry, request) : run(id, entry, request)
      void work.catch(() => finish(id, 'unavailable'))
      return
    }
    if (!stream) return // Frames for a stream that already ended.
    if (stream.socket) return socketFrame(id, stream, stream.socket, kind, payload)
    if (kind === KIND.DATA) {
      const body = stream.body
      if (!body || body.ended) return finish(id, 'protocol')
      body.received += payload.length
      if (body.received > MAX_REQUEST_BODY) return finish(id, 'too_large')
      if (payload.length > MAX_DATA || body.queued + payload.length > dataWindow)
        return finish(id, 'flow_control')
      // Nobody reads it any more: credit it so the manager's upload finishes.
      if (body.cancelled)
        return void (payload.length && send(id, KIND.CREDIT, credit(payload.length)))
      body.queue.push(Buffer.from(payload))
      body.queued += payload.length
      body.wake?.()
    } else if (kind === KIND.END) {
      if (!stream.body || stream.body.ended) return finish(id, 'protocol')
      stream.body.ended = true
      stream.body.wake?.()
    } else if (kind === KIND.CREDIT) {
      if (payload.length !== 4) return finish(id, 'protocol')
      stream.outstanding -= payload.readUInt32BE(0)
      if (stream.outstanding < 0) return finish(id, 'flow_control')
      stream.wake?.()
    } else if (kind === KIND.RESET) {
      finish(id)
    } else {
      finish(id, 'protocol')
    }
  })

  /* ----- WebSockets (`upgrade: true`) ----- */

  /** Frames from the manager for a socket stream. */
  function socketFrame(id: number, stream: Stream, socket: Socket, kind: number, payload: Buffer) {
    if (kind === KIND.RESET) return finish(id)
    if (!socket.open) return finish(id, 'protocol') // Nothing but RESET before the 101.
    if (kind === KIND.WS_TEXT || kind === KIND.WS_BINARY) {
      // The manager may only start a message while under the window.
      if (socket.inbound >= WINDOW || payload.length > MAX_WS_MESSAGE)
        return finish(id, 'flow_control')
      if (socket.closing) return
      const size = payload.length
      socket.inbound += size
      const data = Buffer.from(payload)
      socket.local!.send(
        kind === KIND.WS_TEXT ? data.toString('utf8') : data,
        { binary: kind === KIND.WS_BINARY },
        () => {
          socket.inbound -= size
          if (size && !stream.done) send(id, KIND.CREDIT, credit(size))
        },
      )
    } else if (kind === KIND.WS_CLOSE) {
      if (socket.closing) return
      socket.closing = true
      const code = payload.length >= 2 ? sendableCloseCode(payload.readUInt16BE(0)) : undefined
      const reason =
        payload.length > 2 ? payload.subarray(2).toString('utf8').slice(0, 123) : undefined
      // The local close event answers with our WS_CLOSE and ends the stream.
      if (code === undefined) socket.local!.close()
      else socket.local!.close(code, reason)
    } else if (kind === KIND.CREDIT) {
      if (payload.length !== 4) return finish(id, 'protocol')
      stream.outstanding -= payload.readUInt32BE(0)
      if (stream.outstanding < 0) return finish(id, 'flow_control')
      flushSocket(id, stream, socket)
    } else {
      finish(id, 'protocol')
    }
  }

  /** Messages from the local socket waiting for the manager's window. */
  const held = new Map<number, { data: Buffer; binary: boolean }[]>()

  function flushSocket(id: number, stream: Stream, socket: Socket) {
    const queue = held.get(id)
    while (queue?.length && stream.outstanding < WINDOW && !stream.done) {
      const { data, binary } = queue.shift()!
      stream.outstanding += data.length
      send(id, binary ? KIND.WS_BINARY : KIND.WS_TEXT, data)
    }
    if (!queue?.length) {
      held.delete(id)
      if (socket.local?.isPaused) socket.local.resume()
    }
  }

  async function openSocket(id: number, stream: Stream, request: RequestFrame) {
    local ??= ownServer()
    const { origin, password } = await local
    if (stream.done) return
    const socket = stream.socket!
    const { 'sec-websocket-protocol': protocols, ...headers } = request.headers
    const conn = new WebSocket(
      origin.replace(/^http/i, 'ws') + request.path,
      protocols
        ? protocols
            .split(',')
            .map((p) => p.trim())
            .filter(Boolean)
        : [],
      {
        headers: {
          ...headers,
          Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
        },
        handshakeTimeout: 10_000,
        maxPayload: MAX_WS_MESSAGE,
        perMessageDeflate: false,
        followRedirects: false,
      },
    )
    socket.local = conn
    conn.on('error', () => undefined)
    conn.on('unexpected-response', (_req, res) => {
      // An HTTP answer instead of a socket: pass it back like any response.
      if (stream.done) return void res.destroy()
      const status = res.statusCode === 401 ? 502 : (res.statusCode ?? 502)
      const answer = new Headers()
      for (const [name, value] of Object.entries(res.headers))
        if (typeof value === 'string') answer.set(name, value)
      send(id, KIND.RESPONSE, JSON.stringify({ status, headers: filterResponseHeaders(answer) }))
      res.on('data', (chunk: Buffer) => {
        for (let offset = 0; offset < chunk.length; offset += MAX_DATA)
          send(id, KIND.DATA, chunk.subarray(offset, offset + MAX_DATA))
      })
      res.on('end', () => {
        send(id, KIND.END)
        streams.delete(id)
        stream.done = true
      })
      res.on('error', () => finish(id, 'unavailable'))
    })
    conn.on('open', () => {
      if (stream.done) return void conn.terminate()
      socket.open = true
      const answer: [string, string][] = conn.protocol
        ? [['sec-websocket-protocol', conn.protocol]]
        : []
      send(id, KIND.RESPONSE, JSON.stringify({ status: 101, headers: answer }))
    })
    conn.on('message', (data: RawData, binary: boolean) => {
      if (stream.done || !socket.open) return
      const bytes = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data as ArrayBuffer)
      const queue = held.get(id)
      if (!queue && stream.outstanding < WINDOW) {
        stream.outstanding += bytes.length
        send(id, binary ? KIND.WS_BINARY : KIND.WS_TEXT, bytes)
        return
      }
      // Over the window: hold it and stop reading until the manager credits.
      if (queue) queue.push({ data: bytes, binary })
      else held.set(id, [{ data: bytes, binary }])
      if (!conn.isPaused) conn.pause()
    })
    conn.on('close', (code: number, reason: Buffer) => {
      held.delete(id)
      if (stream.done) return
      if (socket.open) {
        // Messages still held are dropped: the socket is gone either way.
        send(
          id,
          KIND.WS_CLOSE,
          code === 1005 ? undefined : closePayload(code, reason.toString('utf8')),
        )
        streams.delete(id)
        stream.done = true
      } else if (!stream.done) {
        // Never connected and no HTTP answer: the local server is not reachable.
        finish(id, 'unavailable')
      }
    })
  }

  /** The request body as the manager sends it, crediting bytes as the local request reads them. */
  function requestBody(id: number, stream: Stream): ReadableStream<Uint8Array> {
    const body = stream.body!
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          while (!body.queue.length && !body.ended && !stream.done)
            await new Promise<void>((resolve) => (body.wake = resolve))
          body.wake = undefined
          const chunk = body.queue.shift()
          if (chunk) {
            body.queued -= chunk.length
            controller.enqueue(new Uint8Array(chunk))
            send(id, KIND.CREDIT, credit(chunk.length))
          } else if (body.ended) controller.close()
          else controller.error(new Error('stream reset'))
        },
        // The local server answered without reading the whole body (Bun then
        // cancels it). Only the body is dropped: aborting here would also kill
        // the answer that is being read ("Answer too large" / 502 on the app).
        cancel() {
          body.cancelled = true
          if (body.queued && !stream.done) send(id, KIND.CREDIT, credit(body.queued))
          body.queue = []
          body.queued = 0
          body.wake?.()
        },
      },
      { highWaterMark: 0 },
    )
  }

  /** Waits until the manager has room for `size` more bytes of this stream. */
  async function room(stream: Stream, size: number) {
    while (!stream.done && stream.outstanding + size > dataWindow)
      await new Promise<void>((resolve) => (stream.wake = resolve))
    stream.wake = undefined
    while (!stream.done && relay.bufferedAmount > MAX_BUFFERED)
      await new Promise((resolve) => setTimeout(resolve, 20))
  }

  async function run(id: number, stream: Stream, request: RequestFrame) {
    local ??= ownServer()
    const { origin, password } = await local
    if (stream.done) return
    const init: RequestInit & { duplex?: 'half'; timeout?: false } = {
      method: request.method,
      headers: {
        ...request.headers,
        Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
        'accept-encoding': 'identity',
      },
      redirect: 'error',
      signal: stream.abort.signal,
      // Bun: long polls (Desktop's browser attach) may wait hours for their answer.
      // The manager or the app ends them by cancelling the stream.
      timeout: false,
    }
    if (request.body) {
      init.body = requestBody(id, stream)
      init.duplex = 'half'
    }
    const response = await fetch(origin + request.path, init)
    if (stream.done) return void response.body?.cancel().catch(() => undefined)
    if (response.status === 401) {
      // The local server refused the plugin's own password: not the app's fault.
      void response.body?.cancel().catch(() => undefined)
      send(
        id,
        KIND.RESPONSE,
        JSON.stringify({ status: 502, headers: [['content-type', 'application/json']] }),
      )
      send(
        id,
        KIND.DATA,
        JSON.stringify({
          _tag: 'ServiceUnavailableError',
          message: 'This computer refused the OSB plugin',
        }),
      )
      send(id, KIND.END)
      streams.delete(id)
      stream.done = true
      stream.body?.wake?.()
      return
    }
    send(
      id,
      KIND.RESPONSE,
      JSON.stringify({ status: response.status, headers: filterResponseHeaders(response.headers) }),
    )
    const reader = response.body?.getReader()
    try {
      while (reader) {
        const { done, value } = await reader.read()
        if (done) break
        for (let offset = 0; offset < value.length; offset += MAX_DATA) {
          const chunk = value.subarray(offset, offset + MAX_DATA)
          await room(stream, chunk.length)
          if (stream.done) return
          stream.outstanding += chunk.length
          send(id, KIND.DATA, chunk)
        }
      }
    } finally {
      if (stream.done) void reader?.cancel().catch(() => undefined)
    }
    if (stream.done) return
    send(id, KIND.END)
    // The answer is complete; any request body still arriving is dropped.
    streams.delete(id)
    stream.done = true
    stream.body?.wake?.()
  }
}
