import { randomUUID } from 'node:crypto'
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
  const { ticket, ptyID, directory, cursor, sessionID } = frame
  const persistent = frame.type === 'persistent-pty.open'
  if (
    typeof ticket !== 'string' ||
    !/^[\w-]{32,128}$/.test(ticket) ||
    typeof ptyID !== 'string' ||
    !/^pty[\w-]{1,200}$/.test(ptyID) ||
    (persistent
      ? typeof sessionID !== 'string' || !/^ses[\w-]{1,200}$/.test(sessionID)
      : typeof directory !== 'string' ||
        !isAbsolute(directory) ||
        directory.length > 4096 ||
        /[\x00-\x1f]/.test(directory)) ||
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
  let controllerRole = !persistent
  let size = { cols: 80, rows: 24 }
  const attachmentID = persistent ? randomUUID() : undefined
  let tail = Buffer.alloc(0)
  function persistentInput(input?: string) {
    if (!local || !controllerRole) return
    const bytes = input === undefined ? Buffer.alloc(0) : Buffer.from(input)
    const frame = Buffer.alloc(5 + bytes.length)
    frame[0] = input === undefined ? 0 : 1
    frame.writeUInt16BE(size.cols, 1)
    frame.writeUInt16BE(size.rows, 3)
    bytes.copy(frame, 5)
    local.send(frame)
  }

  function role(next: unknown) {
    if (next !== 'controller' && next !== 'observer') return
    controllerRole = next === 'controller'
    send({ type: 'role', role: next })
    if (initialized && controllerRole) persistentInput()
  }

  function persistentMeta(text: string) {
    const msg = JSON.parse(text)
    if (msg.type === 'attached') {
      role(msg.role)
      if (msg.replay?.truncated && Number.isSafeInteger(msg.replay.availableOffset)) {
        outputCursor = msg.replay.availableOffset
        tail = Buffer.alloc(0)
        send({ type: 'reset', cursor: outputCursor })
      }
    } else if (msg.type === 'replay_complete' && Number.isSafeInteger(msg.endOffset)) {
      // Pending UTF-8 bytes will be rendered with the next chunk, so don't acknowledge them yet.
      outputCursor = msg.endOffset - tail.length
      send({ type: 'cursor', cursor: outputCursor })
      initialized = true
      send({ type: 'ready' })
    } else if (msg.type === 'controller_changed') {
      if (msg.attachmentID) role(msg.attachmentID === attachmentID ? 'controller' : 'observer')
      else role('observer')
    } else if (msg.type === 'exited') {
      send({ type: 'exit', exitCode: msg.exitCode })
      relay.close()
    }
  }

  function persistentOutput(bytes: Buffer) {
    const buffer = Buffer.concat([tail, bytes])
    // A binary frame can split UTF-8 mid-character; keep at most three incomplete bytes.
    let boundary = buffer.length
    let lead = boundary - 1
    while (lead >= Math.max(0, boundary - 4) && (buffer[lead] & 0xc0) === 0x80) lead--
    if (lead >= 0 && lead < boundary) {
      const byte = buffer[lead]
      const width =
        byte >= 0xf0 && byte <= 0xf4
          ? 4
          : byte >= 0xe0 && byte <= 0xef
            ? 3
            : byte >= 0xc2 && byte <= 0xdf
              ? 2
              : 1
      if (width > boundary - lead) boundary = lead
    }
    tail = Buffer.from(buffer.subarray(boundary))
    const text = buffer.subarray(0, boundary).toString('utf8')
    const chunks = text.match(/[^]{1,8192}/gu) ?? []
    for (let i = 0; i < chunks.length; i++) {
      // The final part acknowledges the whole binary frame; a lost partial delivery is replayed.
      const final = i === chunks.length - 1
      if (initialized && final) outputCursor += boundary
      send({
        type: 'output',
        data: chunks[i],
        ...(initialized && final ? { cursor: outputCursor } : {}),
      })
    }
  }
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
      if (persistent) persistentInput(input.data)
      else local.send(input.data)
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
        if (persistent) {
          size = { cols, rows }
          persistentInput()
        } else {
          resize = { cols, rows }
          void resizeLoop()
        }
      }
    }
  })

  relay.once('open', () => {
    void openLocal().catch(() => fail('Could not attach to OpenCode terminal'))
  })

  async function openLocal() {
    const { origin, password } = await ownServer()
    const params = persistent
      ? new URLSearchParams()
      : new URLSearchParams({ 'location[directory]': directory as string })
    const prefix = persistent ? '/api/experimental/persistent-pty' : '/api/pty'
    const endpoint = `${origin}${prefix}/${encodeURIComponent(ptyID as string)}`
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
    const { data } = (await info.json()) as {
      data: { status: string; exitCode?: number; sessionID?: string }
    }
    if (persistent && data.sessionID !== sessionID) {
      send({ type: 'error', message: 'Terminal does not belong to this session' })
      relay.close(1008)
      return
    }
    if (data.status === 'exited') {
      send({ type: 'exit', exitCode: data.exitCode })
      relay.close()
      return
    }
    // Authenticate locally with the service's Basic credentials; no ticket or password crosses into the browser.
    const url = new URL(`${endpoint}/connect?${params}`)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('cursor', String(cursor))
    if (attachmentID) {
      url.searchParams.set('attachment_id', attachmentID)
      url.searchParams.set('input_protocol', '1')
    }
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
      if (persistent) {
        try {
          if (binary) persistentOutput(bytes)
          else persistentMeta(bytes.toString('utf8'))
        } catch {
          fail('Invalid persistent terminal frame')
        }
        return
      }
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
      if (!persistent && (code === 1000 || code === 4404)) {
        send({ type: 'exit' })
        relay.close()
      } else {
        relay.close(1012, 'upstream disconnected')
      }
    })
  }
}
