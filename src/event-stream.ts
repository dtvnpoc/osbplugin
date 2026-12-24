import WebSocket from 'ws'
import { ownServer } from './sync-auth.js'

const MAX_EVENT = 96 * 1024

/** Attach an allowlisted SSE source on this plugin's own server. */
export function attachEventStream(
  url: string,
  bearer: string,
  frame: Record<string, unknown>,
  signal: AbortSignal,
) {
  const { ticket, sessionID, after } = frame
  const raw = frame.type === 'raw-events.open'
  if (
    signal.aborted ||
    typeof ticket !== 'string' ||
    !/^[a-f\d]{64}$/i.test(ticket) ||
    (!raw &&
      (typeof sessionID !== 'string' ||
        !/^ses[\w-]{1,200}$/.test(sessionID) ||
        (after != null &&
          (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0))))
  )
    return
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${bearer}`, 'x-osb-ticket': ticket },
    handshakeTimeout: 10_000,
    maxPayload: 1024,
  })
  const controller = new AbortController()
  const abort = () => ws.terminate()
  signal.addEventListener('abort', abort, { once: true })
  ws.on('error', () => undefined)
  ws.on('close', () => {
    controller.abort()
    signal.removeEventListener('abort', abort)
  })
  ws.once('open', () => {
    void follow(
      typeof sessionID === 'string' ? sessionID : '',
      typeof after === 'number' ? after : undefined,
    ).catch(() => {
      if (controller.signal.aborted || ws.readyState !== WebSocket.OPEN) return
      ws.send(
        JSON.stringify({
          type: 'error',
          message: raw
            ? 'Event feed interrupted; events may have been missed'
            : 'Session log connection interrupted',
        }),
      )
      ws.close(1012)
    })
  })

  async function send(value: unknown) {
    const encoded = JSON.stringify(value)
    if (ws.readyState !== WebSocket.OPEN) throw new Error('Stream detached')
    await new Promise<void>((resolve, reject) =>
      ws.send(encoded, (err) => (err ? reject(err) : resolve())),
    )
  }

  async function follow(id: string, after?: number) {
    const { origin, password } = await ownServer()
    const query = new URLSearchParams({ follow: 'true' })
    if (after !== undefined) query.set('after', String(after))
    const path = raw
      ? '/api/event'
      : `/api/experimental/session/${encodeURIComponent(id)}/log?${query}`
    const timeout = setTimeout(() => ws.terminate(), 10_000)
    const res = await fetch(`${origin}${path}`, {
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
      },
      redirect: 'error',
      signal: controller.signal,
    }).finally(() => clearTimeout(timeout))
    if (!raw && res.status === 404) {
      await send({ type: 'error', message: 'Session not found on this client' })
      ws.close(1008)
      return
    }
    if (!res.ok || !res.body || !res.headers.get('content-type')?.startsWith('text/event-stream'))
      throw new Error('OpenCode event stream unavailable')
    if (raw) await send({ type: 'ready' })
    const decoder = new TextDecoder()
    let buffer = ''
    let data = ''
    let name = ''
    let oversized = false
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true })
      let end: number
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end).replace(/\r$/, '')
        buffer = buffer.slice(end + 1)
        if (line.startsWith('event:')) name = line.slice(6).trim()
        else if (line.startsWith('data:') && !oversized) {
          data += line.slice(5).replace(/^ /, '') + '\n'
          if (data.length > MAX_EVENT) {
            oversized = true
            data = ''
          }
        } else if (!line) {
          if (name === 'effect/http-api/stream/failure') throw new Error('OpenCode stream failed')
          if (oversized)
            await send({
              type: 'event',
              name: name || 'relay.oversized',
              data: { omitted: 'Event exceeds the relay size limit' },
            })
          else if (data) {
            let entry = JSON.parse(data)
            if (typeof entry === 'string') entry = JSON.parse(entry)
            if (entry && typeof entry.type === 'string') {
              const seq = raw ? undefined : (entry.durable?.seq ?? entry.seq)
              const event = { type: 'event', name: entry.type, seq, data: entry }
              await send(
                Buffer.byteLength(JSON.stringify(event)) <= MAX_EVENT
                  ? event
                  : { ...event, data: { omitted: 'Event exceeds the relay size limit' } },
              )
              if (!raw && entry.type === 'log.synced') await send({ type: 'ready' })
            }
          }
          name = ''
          data = ''
          oversized = false
        }
      }
      if (buffer.length > MAX_EVENT) {
        buffer = ':'
        oversized = true
        data = ''
      }
    }
    throw new Error('OpenCode event stream ended')
  }
}
