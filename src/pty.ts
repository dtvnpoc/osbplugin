import { isAbsolute } from 'node:path'
import WebSocket from 'ws'
import { ownServer } from './sync-auth.js'

const MAX_BUFFER = 2 * 1024 * 1024
const MAX_FRAME = 128 * 1024

export function attachPty(
  managerUrl: string,
  bearer: string,
  frame: Record<string, unknown>,
  signal: AbortSignal,
): void {
  const { ticket, ptyID, directory, cursor } = frame
  if (
    typeof ticket !== 'string' ||
    !/^[\w-]{32,128}$/.test(ticket) ||
    typeof ptyID !== 'string' ||
    !/^pty[\w-]{1,200}$/.test(ptyID) ||
    typeof directory !== 'string' ||
    !isAbsolute(directory) ||
    directory.length > 4096 ||
    /[\x00-\x1f]/.test(directory) ||
    typeof cursor !== 'number' ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    signal.aborted
  )
    return

  const relay = new WebSocket(managerUrl, {
    headers: { Authorization: `Bearer ${bearer}`, 'x-osb-ticket': ticket },
    handshakeTimeout: 10_000,
    maxPayload: MAX_FRAME,
  })
  let local: WebSocket | undefined
  const controller = new AbortController()
  let outputCursor = cursor
  let initialized = false
  let resize: { cols: number; rows: number } | undefined
  let resizing = false
  let updateSize: ((size: { cols: number; rows: number }) => Promise<void>) | undefined
  const terminate = () => relay.terminate()
  signal.addEventListener('abort', terminate, { once: true })

  function send(frame: Record<string, unknown>) {
    if (relay.readyState !== WebSocket.OPEN) return
    if (relay.bufferedAmount > MAX_BUFFER) {
      relay.terminate()
      return
    }
    relay.send(JSON.stringify(frame))
  }

  function fail(message: string) {
    send({ type: 'error', message })
    relay.close(1011, 'terminal unavailable')
  }

  async function resizeLoop() {
    if (resizing || !updateSize || !initialized) return
    resizing = true
    try {
      while (resize && !controller.signal.aborted) {
        const next = resize
        resize = undefined
        await updateSize(next)
      }
    } catch {
      if (!controller.signal.aborted) send({ type: 'error', message: 'Could not resize terminal' })
    } finally {
      resizing = false
    }
  }

  relay.on('error', () => undefined)
  relay.on('close', () => {
    controller.abort()
    signal.removeEventListener('abort', terminate)
    local?.terminate()
  })
  relay.on('message', (data, binary) => {
    if (binary || !initialized || local?.readyState !== WebSocket.OPEN) return
    let input: Record<string, unknown>
    try {
      input = JSON.parse(data.toString())
    } catch {
      return
    }
    if (input?.type === 'input' && typeof input.data === 'string' && input.data.length <= 16_384) {
      if (local.bufferedAmount > MAX_BUFFER) return fail('Terminal input is backed up')
      local.send(input.data)
    } else if (input?.type === 'resize') {
      const { cols, rows } = input
      if (
        typeof cols === 'number' &&
        typeof rows === 'number' &&
        Number.isInteger(cols) &&
        Number.isInteger(rows) &&
        cols > 0 &&
        cols <= 500 &&
        rows > 0 &&
        rows <= 300
      ) {
        resize = { cols, rows }
        void resizeLoop()
      }
    }
  })

  relay.once('open', () => {
    void openLocal().catch(() => fail('Could not attach to OpenCode terminal'))
  })

  async function openLocal() {
    const { origin, password } = await ownServer()
    const params = new URLSearchParams({ 'location[directory]': directory as string })
    const endpoint = `${origin}/api/pty/${encodeURIComponent(ptyID as string)}`
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
    const request = (path: string, init: RequestInit = {}) =>
      fetch(`${endpoint}${path}?${params}`, {
        ...init,
        headers: { Authorization: authorization, ...init.headers },
        redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
      })
    const info = await request('')
    if (info.status === 404) {
      send({ type: 'exit' })
      relay.close()
      return
    }
    if (!info.ok) throw new Error('terminal info')
    const { data } = (await info.json()) as { data: { status: string; exitCode?: number } }
    if (data.status === 'exited') {
      send({ type: 'exit', exitCode: data.exitCode })
      relay.close()
      return
    }
    // Authenticate locally with the service's Basic credentials; no ticket or password crosses into the browser.
    const url = new URL(`${endpoint}/connect?${params}`)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('cursor', String(cursor))
    if (controller.signal.aborted) return
    updateSize = async (size) => {
      const response = await request('', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size }),
      })
      await response.body?.cancel()
      if (!response.ok) throw new Error('terminal resize')
    }
    local = new WebSocket(url, {
      headers: { Authorization: authorization },
      maxPayload: MAX_BUFFER * 4,
      handshakeTimeout: 5_000,
    })
    local.on('error', () => fail('OpenCode terminal connection failed'))
    local.on('message', (raw, binary) => {
      const bytes = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw)
      if (binary && bytes[0] === 0) {
        try {
          const { cursor: absolute } = JSON.parse(bytes.subarray(1).toString('utf8'))
          if (typeof absolute === 'number' && Number.isSafeInteger(absolute) && absolute >= 0) {
            outputCursor = absolute
            send({ type: 'cursor', cursor: absolute })
            if (!initialized) {
              initialized = true
              send({ type: 'ready' })
            }
          }
        } catch {
          fail('Invalid OpenCode terminal cursor')
        }
        return
      }
      const text = bytes.toString('utf8')
      for (const chunk of text.match(/[^]{1,8192}/gu) ?? []) {
        if (initialized) outputCursor += chunk.length
        send({ type: 'output', data: chunk, ...(initialized ? { cursor: outputCursor } : {}) })
      }
    })
    local.on('close', (code) => {
      if (controller.signal.aborted || relay.readyState !== WebSocket.OPEN) return
      if (code === 1000 || code === 4404) {
        send({ type: 'exit' })
        relay.close()
      } else {
        relay.close(1012, 'upstream disconnected')
      }
    })
  }
}
