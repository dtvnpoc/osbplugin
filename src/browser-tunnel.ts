import { isAbsolute } from 'node:path'
import WebSocket, { type RawData } from 'ws'
import { ownServer } from './sync-auth.js'

const MAX_FRAME = 128 * 1024
const MAX_BUFFER = 512 * 1024

/** The caller already owns an OpenCode attachment; only OpenCode can issue or consume its ticket. */
export function attachBrowserTunnel(
  relayURL: string,
  bearer: string,
  frame: Record<string, unknown>,
  signal: AbortSignal,
) {
  const { ticket, upstreamTicket, sessionID, connectionID, directory, protocol } = frame
  if (
    signal.aborted ||
    protocol !== 1 ||
    typeof ticket !== 'string' ||
    !/^[a-f\d]{64}$/i.test(ticket) ||
    typeof upstreamTicket !== 'string' ||
    !/^[\w-]{43}$/.test(upstreamTicket) ||
    typeof sessionID !== 'string' ||
    !/^ses[\w-]{1,200}$/.test(sessionID) ||
    typeof connectionID !== 'string' ||
    !/^[\w-]{1,128}$/.test(connectionID) ||
    typeof directory !== 'string' ||
    !isAbsolute(directory) ||
    directory.length > 4096 ||
    /[\x00-\x1f\x7f]/.test(directory)
  )
    return

  const opts = { maxPayload: MAX_FRAME, perMessageDeflate: false, handshakeTimeout: 8000 }
  const relay = new WebSocket(relayURL, {
    ...opts,
    headers: { Authorization: `Bearer ${bearer}`, 'x-osb-ticket': ticket },
  })
  let local: WebSocket | undefined
  const terminate = () => relay.terminate()
  signal.addEventListener('abort', terminate, { once: true })
  relay.on('error', () => undefined)
  relay.on('close', () => {
    signal.removeEventListener('abort', terminate)
    if (local?.readyState === WebSocket.OPEN) local.close(1000, 'OSB attachment detached')
    else if (local?.readyState === WebSocket.CONNECTING) local.terminate()
  })

  function pipe(target: WebSocket | undefined, payload: RawData, binary: boolean) {
    if (!binary || target?.readyState !== WebSocket.OPEN) {
      relay.close(1008, 'binary tunnel required')
      return
    }
    if (target.bufferedAmount > MAX_BUFFER) {
      relay.close(1013, 'tunnel backed up')
      return
    }
    target.send(payload as Buffer, { binary: true }, (error) => {
      if (error) relay.close(1012, 'tunnel interrupted')
    })
  }
  relay.on('message', (payload, binary) => pipe(local, payload, binary))
  relay.once('open', () => {
    void openLocal().catch(() => relay.close(1012, 'OpenCode unavailable'))
  })

  async function openLocal() {
    const { origin } = await ownServer()
    if (relay.readyState !== WebSocket.OPEN || signal.aborted) return
    const url = new URL('/api/experimental/browser/tunnel', origin)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    // Location is a route selector, not a network destination. Encode it in the
    // location query so paths with spaces and Unicode reach OpenCode unchanged.
    url.searchParams.set('location[directory]', directory as string)
    const upstream = new WebSocket(url, {
      ...opts,
      headers: {
        'x-opencode-browser-ticket': upstreamTicket as string,
        'x-opencode-browser-session': sessionID as string,
        'x-opencode-browser-connection': connectionID as string,
        'x-opencode-browser-protocol': '1',
      },
    })
    local = upstream
    upstream.once('unexpected-response', (_request, response) => {
      response.resume()
      if (response.statusCode === 403 || response.statusCode === 401) {
        relay.send('{"type":"rejected"}', () => relay.close(4403))
      } else relay.close(1012)
      upstream.terminate()
    })
    upstream.on('error', () => {
      if (relay.readyState === WebSocket.OPEN && upstream.readyState !== WebSocket.CLOSING)
        relay.close(1012, 'OpenCode tunnel unavailable')
    })
    upstream.once('open', () => {
      if (relay.readyState === WebSocket.OPEN) relay.send('{"type":"ready"}')
      else upstream.close()
    })
    upstream.on('message', (payload, binary) => pipe(relay, payload, binary))
    upstream.on('close', (code) => {
      if (relay.readyState === WebSocket.OPEN) {
        relay.close(code === 1000 || code === 4001 || code === 4002 ? code : 1012)
      }
    })
  }
}
