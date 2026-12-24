import { randomUUID } from 'node:crypto'
import { Agent, request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { StreamMux } from '@opencode/plugin-browser/experimental/stream'
import WebSocket from 'ws'
import { ownServer } from './sync-auth.js'

const MAX_PREVIEW = 16 * 1024
const active = new Set<string>()

type Binding = { sessionID: string; connectionID: string }

/** Read-only chat preview. OpenCode owns the attachment, ticket and egress policy. */
export function attachBrowserPreview(
  relayURL: string,
  bearer: string,
  frame: Record<string, unknown>,
  signal: AbortSignal,
) {
  const { ticket, sessionID, directory } = frame
  if (
    signal.aborted ||
    typeof ticket !== 'string' ||
    !/^[a-f\d]{64}$/i.test(ticket) ||
    typeof sessionID !== 'string' ||
    !/^ses[\w-]{1,200}$/.test(sessionID) ||
    typeof directory !== 'string' ||
    !directory ||
    directory.length > 4096 ||
    /[\x00-\x1f]/.test(directory)
  )
    return

  const relay = new WebSocket(relayURL, {
    headers: { Authorization: `Bearer ${bearer}`, 'x-osb-ticket': ticket },
    handshakeTimeout: 8_000,
    maxPayload: 8192,
  })
  const lifetime = new AbortController()
  let native: WebSocket | undefined
  let mux: StreamMux.ClientMux | undefined
  let owns = false
  let busy = false
  const stop = () => relay.terminate()
  signal.addEventListener('abort', stop, { once: true })
  relay.on('error', () => undefined)
  relay.once('close', () => {
    lifetime.abort()
    signal.removeEventListener('abort', stop)
    if (mux) mux.close()
    else if (native?.readyState === WebSocket.CONNECTING) native.terminate()
    else native?.close()
    if (owns) active.delete(sessionID)
  })
  function send(value: unknown) {
    if (relay.readyState !== WebSocket.OPEN) return
    if (relay.bufferedAmount > 256 * 1024) {
      relay.terminate()
      return
    }
    relay.send(JSON.stringify(value))
  }
  function fail(message: string) {
    if (relay.readyState !== WebSocket.OPEN) return
    relay.send(JSON.stringify({ type: 'error', message }), () => relay.close(1000))
  }
  relay.once('open', () => {
    void start(sessionID, directory).catch(() =>
      fail('Could not attach to OpenCode. Check that the native browser tunnel is enabled.'),
    )
  })
  relay.on('message', (raw) => {
    if (busy || !mux) return
    let msg: { type?: string; url?: unknown }
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (msg?.type !== 'preview' || typeof msg.url !== 'string') return
    const url = previewURL(msg.url)
    if (!url) {
      send({
        type: 'error',
        message: 'Use an HTTP URL on localhost or 127.0.0.1, without credentials.',
      })
      return
    }
    busy = true
    void readPreview(mux, url, AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)]))
      .then((preview) => send({ type: 'preview', url: url.href, ...preview }))
      .catch(() =>
        send({
          type: 'error',
          message: 'OpenCode blocked the destination, or the preview did not respond.',
        }),
      )
      .finally(() => {
        busy = false
      })
  })

  async function start(id: string, path: string) {
    if (active.has(id)) {
      fail('A preview is already attached to this session.')
      return
    }
    active.add(id)
    owns = true
    const { origin, password } = await ownServer()
    const query = new URLSearchParams({ 'location[directory]': path })
    const auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
    const requestLocal = (route: string, body?: unknown, requestSignal = lifetime.signal) =>
      fetch(`${origin}${route}?${query}`, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        signal: requestSignal,
        headers: {
          Authorization: auth,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify({ input: body }) }),
      })
    const session = await requestLocal(
      `/api/session/${id}`,
      undefined,
      AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]),
    )
    if (!session.ok) throw new Error('Session unavailable')
    const result = (await session.json()) as {
      data?: Session
      location?: { directory?: string }
      permissions?: Session['permissions']
    }
    const info = result.data ?? result
    if (info.location?.directory !== path) {
      fail('The OpenCode session moved. Reopen the preview.')
      return
    }
    if (
      info.permissions?.some(
        (rule) => rule.action === 'browser' && rule.resource === '*' && rule.effect === 'allow',
      )
    ) {
      fail('A native browser may already be attached. Detach it first.')
      return
    }
    const binding: Binding = { sessionID: id, connectionID: randomUUID() }
    const endpoint = '/api/rpc/experimental.browser/'
    const attach = new AbortController()
    const closed = AbortSignal.any([attach.signal, lifetime.signal])
    const startup = AbortSignal.any([closed, AbortSignal.timeout(9000)])
    void requestLocal(`${endpoint}attach`, { ...binding, version: 4 }, closed)
      .then((res) => res.body?.cancel())
      .catch(() => undefined)
    let upstreamTicket: string | undefined
    try {
      for (let i = 0; i < 15 && !startup.aborted; i++) {
        const res = await requestLocal(
          `${endpoint}tunnel.ticket`,
          { ...binding, protocol: 1 },
          AbortSignal.any([startup, AbortSignal.timeout(2500)]),
        )
        const body = (await res.json()) as { output?: { ticket?: string; protocol?: number } }
        if (res.ok && body.output?.protocol === 1 && /^[\w-]{43}$/.test(body.output.ticket ?? '')) {
          upstreamTicket = body.output.ticket
          break
        }
        await delay(250, undefined, { signal: startup })
      }
      if (!upstreamTicket || startup.aborted) throw new Error('No native ticket')
      const url = new URL(`/api/experimental/browser/tunnel?${query}`, origin)
      url.protocol = 'ws:'
      const ws = new WebSocket(url, {
        handshakeTimeout: 5000,
        perMessageDeflate: false,
        maxPayload: 128 * 1024,
        headers: {
          'x-opencode-browser-ticket': upstreamTicket,
          'x-opencode-browser-session': id,
          'x-opencode-browser-connection': binding.connectionID,
          'x-opencode-browser-protocol': '1',
        },
      })
      native = ws
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve)
        ws.on('error', reject)
        ws.once('close', () => reject(new Error('Native socket closed')))
      })
      if (closed.aborted) {
        ws.close()
        return
      }
      mux = StreamMux.createClientMux({
        get readyState() {
          return ws.readyState
        },
        get bufferedAmount() {
          return ws.bufferedAmount
        },
        send: (data, cb) => ws.send(data, cb),
        close: (code, reason) => ws.close(code, reason),
        terminate: () => ws.terminate(),
        onMessage(listener) {
          const fn = (data: Buffer, binary: boolean) => listener(binary ? data : data.toString())
          ws.on('message', fn)
          return () => ws.off('message', fn)
        },
        onClose(listener) {
          const fn = (code: number, reason: Buffer) => listener(code, reason.toString())
          ws.on('close', fn)
          return () => ws.off('close', fn)
        },
        onError(listener) {
          ws.on('error', listener)
          return () => ws.off('error', listener)
        },
      })
      void mux.closed.then(() => {
        if (!lifetime.signal.aborted) fail('OpenCode closed the browser attachment.')
      })
      send({ type: 'ready' })
    } finally {
      if (!mux) attach.abort()
    }
  }
}

type Session = {
  location?: { directory?: string }
  permissions?: { action: string; resource: string; effect: string }[]
}

export function previewURL(value: string): URL | undefined {
  if (value.length > 2048) return
  try {
    const url = new URL(value)
    if (
      url.protocol !== 'http:' ||
      (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') ||
      url.username ||
      url.password
    )
      return
    url.hash = ''
    return url
  } catch {
    return
  }
}

async function readPreview(mux: StreamMux.ClientMux, url: URL, signal: AbortSignal) {
  const socket = await mux.openStream({ host: url.hostname, port: Number(url.port || 80) }, signal)
  const agent = new Agent()
  // This Agent can only use the socket already opened by OpenCode's multiplexer.
  agent.createConnection = () => socket as ReturnType<Agent['createConnection']>
  try {
    return await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request(
        url,
        {
          agent,
          signal,
          method: 'GET',
          maxHeaderSize: 8192,
          headers: { Connection: 'close', Accept: 'text/plain, text/html, application/json' },
        },
        (res) => {
          const status = res.statusCode ?? 0
          const mime = (res.headers['content-type'] ?? '').toLowerCase().split(';')[0].trim()
          res.on('error', reject)
          if (status >= 300 && status < 400) {
            res.destroy()
            resolve({ status, text: 'Redirect not followed.' })
            return
          }
          if (!mime.startsWith('text/') && mime !== 'application/json') {
            res.destroy()
            resolve({ status, text: 'Non-text response omitted.' })
            return
          }
          const parts: Buffer[] = []
          let size = 0
          const finish = (truncated = false) =>
            resolve({
              status,
              text:
                Buffer.concat(parts).toString('utf8').slice(0, 8192) +
                (truncated ? '\n[Preview truncated]' : ''),
            })
          res.on('data', (chunk: Buffer) => {
            parts.push(chunk.subarray(0, MAX_PREVIEW - size))
            size += chunk.length
            if (size > MAX_PREVIEW) {
              finish(true)
              res.destroy()
            }
          })
          res.once('end', () => finish())
        },
      )
      req.once('error', reject)
      req.end()
    })
  } finally {
    agent.destroy()
    socket.destroy()
  }
}
