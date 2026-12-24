import WebSocket from 'ws'
import { ownServer } from './sync-auth.js'

/** Opt-in connection check. No provider frames or credentials cross the OSB relay. */
export function attachVoice(
  relayURL: string,
  bearer: string,
  frame: Record<string, unknown>,
  signal: AbortSignal,
  locate: (sessionID: string) => Promise<string | undefined>,
) {
  const { ticket, sessionID } = frame
  if (
    signal.aborted ||
    typeof ticket !== 'string' ||
    !/^[a-f\d]{64}$/i.test(ticket) ||
    typeof sessionID !== 'string' ||
    !/^ses[\w-]{1,200}$/.test(sessionID)
  )
    return
  const relay = new WebSocket(relayURL, {
    headers: { Authorization: `Bearer ${bearer}`, 'x-osb-ticket': ticket },
    maxPayload: 1024,
    handshakeTimeout: 8000,
  })
  const life = new AbortController()
  let upstream: WebSocket | undefined
  let closeTimer: NodeJS.Timeout | undefined
  const stop = () => relay.terminate()
  signal.addEventListener('abort', stop, { once: true })
  relay.on('error', stop)
  relay.on('message', stop)
  relay.once('close', () => {
    life.abort()
    signal.removeEventListener('abort', stop)
    if (upstream?.readyState === WebSocket.OPEN) {
      upstream.close(1000)
      closeTimer = setTimeout(() => upstream?.terminate(), 1500)
      closeTimer.unref()
    } else if (upstream?.readyState === WebSocket.CONNECTING) upstream.terminate()
  })
  function fail() {
    if (relay.readyState === WebSocket.OPEN) relay.send('{"type":"error"}', () => relay.close(1012))
  }
  relay.once('open', () => {
    void start(sessionID).catch(fail)
  })

  async function start(id: string) {
    // A host operator must explicitly allow an exact loopback provider endpoint and model.
    const model = process.env.OSB_VOICE_TEST_MODEL
    const endpoint = process.env.OSB_VOICE_TEST_URL
    if (!model || !endpoint) throw new Error('Voice test is disabled')
    const target = new URL(endpoint)
    if (
      target.protocol !== 'ws:' ||
      target.hostname !== '127.0.0.1' ||
      !target.port ||
      target.username ||
      target.password ||
      target.hash
    )
      throw new Error('Invalid fixture endpoint')
    const directory = await locate(id)
    if (!directory || life.signal.aborted) throw new Error('Session unavailable')
    const { origin, password } = await ownServer()
    const response = await fetch(new URL('/api/experimental/voice/session', origin), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([life.signal, AbortSignal.timeout(8000)]),
      headers: {
        Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
        'Content-Type': 'application/json',
        'x-opencode-directory': directory,
      },
      body: JSON.stringify({ model, transport: { type: 'websocket' } }),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Voice broker refused setup')
    }
    const { data } = (await response.json()) as {
      data?: { transport?: { type?: string; url?: string; token?: string; expiresAt?: number } }
    }
    const transport = data?.transport
    if (life.signal.aborted || relay.readyState !== WebSocket.OPEN) return
    const now = Date.now() / 1000
    if (
      transport?.type !== 'websocket' ||
      transport.url !== target.href ||
      typeof transport.token !== 'string' ||
      !/^[!-~]{1,4096}$/.test(transport.token) ||
      typeof transport.expiresAt !== 'number' ||
      !Number.isFinite(transport.expiresAt) ||
      transport.expiresAt <= now ||
      transport.expiresAt > now + 90
    ) {
      throw new Error('Unexpected voice descriptor')
    }
    const socket = (upstream = new WebSocket(target, {
      headers: { Authorization: `Bearer ${transport.token}` },
      followRedirects: false,
      handshakeTimeout: 5000,
      maxPayload: 64 * 1024,
    }))
    socket.on('error', () => undefined)
    socket.once('open', () => {
      if (relay.readyState === WebSocket.OPEN) relay.send('{"type":"ready"}')
      else socket.close(1000)
    })
    socket.once('close', () => {
      clearTimeout(closeTimer)
      if (!life.signal.aborted) fail()
    })
  }
}
