import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  KIND,
  MAX_DATA,
  BIG_WINDOW,
  WINDOW,
  attachTunnel,
  checkRequestPath,
  decodeFrame,
  encodeFrame,
  filterRequestHeaders,
  filterResponseHeaders,
  type Frame,
} from './tunnel.js'

const TICKET = 'ab'.repeat(32)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('frames round-trip', () => {
  const frame = decodeFrame(encodeFrame(0xfffffffe, KIND.DATA, 'hi'))
  assert.deepEqual(
    { ...frame, payload: frame?.payload.toString() },
    { stream: 0xfffffffe, kind: KIND.DATA, payload: 'hi' },
  )
  assert.equal(decodeFrame(Buffer.alloc(4)), undefined)
  assert.equal(decodeFrame(encodeFrame(1, KIND.END))?.payload.length, 0)
})

test('request paths: allowed, invalid and blocked', () => {
  for (const ok of [
    '/api/session',
    '/api/session/ses_1/message?limit=200&cursor=a%2Fb',
    '/api/fs/list?location%5Bdirectory%5D=%2Fhome%2Fu',
    '/api/file/C%3A',
    '/api/rpc/other/x',
    '/api/session/',
  ])
    assert.equal(checkRequestPath(ok), undefined, ok)
  for (const bad of [
    '/api/session/../pair',
    '/api/%2e%2e/pair',
    '/api/a%2Fb',
    '/api/a%5Cb',
    '/api/a\\b',
    '/api//session',
    '/api/a%00',
    '/api/a b',
    '/api/a#b',
    '/api/%E0%A4%A',
    '/session',
    'api/session',
    '/api',
    42,
  ])
    assert.equal(checkRequestPath(bad), 'invalid_path', String(bad))
  for (const blocked of [
    '/api/pair',
    '/API/PAIR',
    '/api/p%61ir',
    '/api/debug/location',
    '/api/rpc/osbplugin/status',
    '/api/rpc/OSBPLUGIN-x/y',
    '/api/experimental/machine',
    '/api/experimental/machine/file/read?path=x',
  ])
    assert.equal(checkRequestPath(blocked), 'blocked', blocked)
  // /auth/* never starts with /api/.
  assert.equal(checkRequestPath('/auth/connect/x'), 'invalid_path')
})

test('header filters', () => {
  assert.deepEqual(
    filterRequestHeaders([
      ['Accept', 'text/event-stream'],
      ['authorization', 'Basic x'],
      ['cookie', 'a=b'],
      ['x-opencode-directory', '%2Fhome'],
      ['content-type', 'a\r\nx: y'],
      ['host', 'evil'],
      'junk',
    ]),
    { accept: 'text/event-stream', 'x-opencode-directory': '%2Fhome' },
  )
  // Desktop's live browser tunnel needs its ticket headers; other x- headers stay out.
  assert.deepEqual(
    filterRequestHeaders([
      ['x-opencode-browser-ticket', 't'],
      ['x-opencode-browser-session', 'ses_1'],
      ['x-opencode-browser-connection', 'c'],
      ['x-opencode-browser-protocol', '1'],
      ['x-opencode-browser-other', 'no'],
    ]),
    {
      'x-opencode-browser-ticket': 't',
      'x-opencode-browser-session': 'ses_1',
      'x-opencode-browser-connection': 'c',
      'x-opencode-browser-protocol': '1',
    },
  )
  const headers = new Headers({
    'content-type': 'application/json',
    'content-length': '2',
    'set-cookie': 'a=b',
    'x-opencode-stream': 's',
    'access-control-allow-origin': '*',
  })
  assert.deepEqual(filterResponseHeaders(headers).sort(), [
    ['content-length', '2'],
    ['content-type', 'application/json'],
    ['x-opencode-stream', 's'],
  ])
})

type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: number }

/** A fake local OpenCode found through service.json, and a fake manager the tunnel dials. */
async function harness(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  onSocket?: (socket: WebSocket, req: IncomingMessage) => void,
  window?: number,
) {
  const root = await mkdtemp(join(tmpdir(), 'osb-tunnel-'))
  const seen: Seen[] = []
  const closed: string[] = []
  const local = createServer((req, res) => {
    const entry: Seen = { method: req.method!, url: req.url!, headers: req.headers, body: 0 }
    seen.push(entry)
    req.on('data', (c: Buffer) => (entry.body += c.length))
    res.on('close', () => closed.push(req.url!))
    handler(req, res)
  })
  if (onSocket) {
    // Local sockets: password checked like OpenCode, otherwise the HTTP handler answers.
    const wss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols) => (protocols.has('opencode.v1') ? 'opencode.v1' : false),
    })
    local.on('upgrade', (req, socket, head) => {
      seen.push({ method: 'UPGRADE', url: req.url!, headers: req.headers, body: 0 })
      const ok =
        req.headers.authorization === 'Basic ' + Buffer.from('opencode:local-pw').toString('base64')
      if (!ok || req.url!.includes('refuse')) {
        socket.end(
          'HTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\ncontent-length: 13\r\n\r\n{"gone":true}',
        )
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => onSocket(ws, req))
    })
  }
  local.listen(0, '127.0.0.1')
  await once(local, 'listening')
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = root
  await mkdir(join(root, 'opencode'))
  await writeFile(
    join(root, 'opencode', 'service.json'),
    JSON.stringify({
      pid: process.pid,
      url: `http://127.0.0.1:${(local.address() as AddressInfo).port}`,
      password: 'local-pw',
    }),
  )

  const manager = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(manager, 'listening')
  const upgrade: Record<string, string | undefined> = {}
  const frames: Frame[] = []
  let waiters: (() => void)[] = []
  const connected = new Promise<WebSocket>((resolve) => {
    manager.on('connection', (socket, req) => {
      upgrade.authorization = req.headers.authorization
      upgrade.ticket = req.headers['x-osb-ticket'] as string
      upgrade.plugin = req.headers['x-osb-plugin'] as string
      upgrade.window = req.headers['x-osb-tunnel-window'] as string
      socket.on('message', (data: Buffer) => {
        frames.push(decodeFrame(data)!)
        for (const w of waiters) w()
        waiters = []
      })
      resolve(socket)
    })
  })
  const abort = new AbortController()
  attachTunnel(
    `ws://127.0.0.1:${(manager.address() as AddressInfo).port}`,
    'client-token',
    { type: 'tunnel.open', ticket: TICKET, ...(window ? { window } : {}) },
    abort.signal,
  )
  const socket = await connected

  const request = (stream: number, method: string, path: string, extra: object = {}) =>
    socket.send(
      encodeFrame(
        stream,
        KIND.REQUEST,
        JSON.stringify({ method, path, headers: [], body: false, upgrade: false, ...extra }),
      ),
    )
  const until = async (ok: () => boolean, what: string, ms = 5000) => {
    const end = Date.now() + ms
    while (!ok()) {
      if (Date.now() > end) throw new Error(`timeout: ${what}`)
      await Promise.race([new Promise<void>((r) => waiters.push(r)), sleep(50)])
    }
  }
  const of = (stream: number) => frames.filter((f) => f.stream === stream)
  const response = (stream: number) => {
    const head = of(stream).find((f) => f.kind === KIND.RESPONSE)
    return head && JSON.parse(head.payload.toString())
  }
  const body = (stream: number) =>
    Buffer.concat(
      of(stream)
        .filter((f) => f.kind === KIND.DATA)
        .map((f) => f.payload),
    )
  const ended = (stream: number) =>
    of(stream).some((f) => f.kind === KIND.END || f.kind === KIND.RESET)
  const reset = (stream: number) =>
    of(stream)
      .find((f) => f.kind === KIND.RESET)
      ?.payload.toString()
  const cleanup = async () => {
    abort.abort()
    manager.close()
    local.closeAllConnections()
    local.close()
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
  }
  return {
    socket,
    upgrade,
    frames,
    seen,
    closed,
    request,
    until,
    of,
    response,
    body,
    ended,
    reset,
    cleanup,
  }
}

test('GET round trip: local password added, headers filtered both ways', async () => {
  const h = await harness((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'x=y', etag: '"1"' })
    res.end(JSON.stringify({ url: req.url }))
  })
  try {
    assert.equal(h.upgrade.authorization, 'Bearer client-token')
    assert.equal(h.upgrade.ticket, TICKET)
    assert.ok(h.upgrade.plugin)
    h.request(1, 'GET', '/api/session?limit=2', {
      headers: [
        ['accept', 'application/json'],
        ['authorization', 'Basic bWFuYWdlcg=='],
        ['cookie', 'session=1'],
      ],
    })
    await h.until(() => h.ended(1), 'stream 1 ends')
    assert.equal(h.response(1).status, 200)
    const names = h.response(1).headers.map(([n]: string[]) => n)
    assert.ok(
      names.includes('etag') && names.includes('content-type') && !names.includes('set-cookie'),
    )
    assert.deepEqual(JSON.parse(h.body(1).toString()), { url: '/api/session?limit=2' })
    assert.equal(h.of(1).at(-1)?.kind, KIND.END)
    const local = h.seen[0]
    assert.equal(
      local.headers.authorization,
      'Basic ' + Buffer.from('opencode:local-pw').toString('base64'),
    )
    assert.equal(local.headers['accept-encoding'], 'identity')
    assert.equal(local.headers.cookie, undefined)
    assert.equal(local.headers.accept, 'application/json')
  } finally {
    await h.cleanup()
  }
})

test('refused requests never reach the local server', async () => {
  const h = await harness((_req, res) => res.end('{}'))
  try {
    h.request(1, 'GET', '/api/pair')
    h.request(3, 'GET', '/api/%2e%2e/pair')
    h.request(5, 'GET', '/api/experimental/machine/file/read?path=x')
    h.request(7, 'CONNECT', '/api/session')
    h.request(9, 'POST', '/api/session', { upgrade: true })
    h.request(11, 'GET', '/api/pair', { upgrade: true })
    for (const id of [1, 3, 5, 7, 9, 11]) await h.until(() => h.ended(id), `stream ${id}`)
    assert.deepEqual([1, 3, 5, 7, 9, 11].map(h.reset), [
      'blocked',
      'invalid_path',
      'blocked',
      'invalid_method',
      'invalid_request',
      'blocked',
    ])
    await sleep(100)
    assert.equal(h.seen.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('POST body streams through with credit', async () => {
  const h = await harness((req, res) => {
    let size = 0
    req.on('data', (c: Buffer) => (size += c.length))
    req.on('end', () => res.end(JSON.stringify({ size })))
  })
  try {
    const total = 300 * 1024
    h.request(1, 'POST', '/api/experimental/fs/write', {
      body: true,
      headers: [['content-type', 'application/octet-stream']],
    })
    let sent = 0
    let credited = 0
    const creditOf = () =>
      h
        .of(1)
        .filter((f) => f.kind === KIND.CREDIT)
        .reduce((n, f) => n + f.payload.readUInt32BE(0), 0)
    while (sent < total) {
      // Respect the plugin's window like the manager does.
      await h.until(() => sent - creditOf() + MAX_DATA <= WINDOW, 'credit for upload')
      const size = Math.min(MAX_DATA, total - sent)
      h.socket.send(encodeFrame(1, KIND.DATA, Buffer.alloc(size, 7)))
      sent += size
    }
    h.socket.send(encodeFrame(1, KIND.END))
    await h.until(() => h.ended(1), 'upload answered')
    credited = creditOf()
    assert.equal(JSON.parse(h.body(1).toString()).size, total)
    assert.equal(credited, total)
  } finally {
    await h.cleanup()
  }
})

test('an answer sent before the body is read still arrives whole', async () => {
  // OpenCode's interrupt answers without reading `{}`; the runtime then
  // cancels the request body. That must not abort the answer (it was a 502).
  const h = await harness((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '21' })
    res.end('{"interrupted":false}')
  })
  try {
    for (const id of [1, 3, 5, 7, 9]) {
      h.request(id, 'POST', '/api/session/ses_1/interrupt', {
        body: true,
        headers: [['content-type', 'application/json']],
      })
      await sleep(id === 1 ? 0 : 30)
      h.socket.send(encodeFrame(id, KIND.DATA, Buffer.from('{}')))
      h.socket.send(encodeFrame(id, KIND.END))
    }
    for (const id of [1, 3, 5, 7, 9]) await h.until(() => h.ended(id), `stream ${id}`)
    for (const id of [1, 3, 5, 7, 9]) {
      assert.equal(h.reset(id), undefined, `stream ${id} was not reset`)
      assert.equal(h.response(id).status, 200)
      assert.equal(h.body(id).toString(), '{"interrupted":false}')
    }
  } finally {
    await h.cleanup()
  }
})

test('event streams arrive incrementally and stop at the window until credited', async () => {
  let push: ((s: string) => void) | undefined
  const h = await harness((req, res) => {
    if (req.url?.startsWith('/api/event')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      push = (s) => res.write(s)
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(Buffer.alloc(WINDOW + 100 * 1024, 1))
  })
  try {
    h.request(1, 'GET', '/api/event')
    await h.until(() => !!h.response(1) && !!push, 'event stream head')
    assert.equal(h.response(1).headers[0][1], 'text/event-stream')
    for (const n of [1, 2, 3]) {
      push!(`data: {"n":${n}}\n\n`)
      await h.until(() => h.body(1).toString().includes(`"n":${n}`), `frame ${n}`)
    }
    assert.equal(h.body(1).toString(), 'data: {"n":1}\n\ndata: {"n":2}\n\ndata: {"n":3}\n\n')
    assert.ok(!h.ended(1))

    h.request(3, 'GET', '/api/blob')
    // Chunk sizes vary, so the plugin stalls somewhere in the last 64 KiB of the window.
    await h.until(() => h.body(3).length > WINDOW - MAX_DATA, 'window filled')
    await sleep(200)
    const stalled = h.body(3).length
    assert.ok(stalled <= WINDOW && !h.ended(3), `stops at the window (${stalled})`)
    let credited = 0
    while (!h.ended(3)) {
      const received = h.body(3).length
      if (received > credited) {
        const grant = Buffer.alloc(4)
        grant.writeUInt32BE(received - credited, 0)
        h.socket.send(encodeFrame(3, KIND.CREDIT, grant))
        credited = received
      }
      await h.until(() => h.ended(3) || h.body(3).length > credited, 'more after credit')
    }
    assert.equal(h.body(3).length, WINDOW + 100 * 1024)
    assert.equal(h.of(3).at(-1)?.kind, KIND.END)
  } finally {
    await h.cleanup()
  }
})

test('local 401 becomes 502; manager RESET aborts the local request', async () => {
  const h = await harness((req, res) => {
    if (req.url === '/api/unauthorized') {
      res.writeHead(401, { 'content-type': 'application/json' })
      return res.end('{"_tag":"UnauthorizedError"}')
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(': hi\n\n')
  })
  try {
    h.request(1, 'GET', '/api/unauthorized')
    await h.until(() => h.ended(1), '401 answered')
    assert.equal(h.response(1).status, 502)
    assert.match(h.body(1).toString(), /ServiceUnavailableError/)

    h.request(3, 'GET', '/api/event')
    await h.until(() => h.body(3).length > 0, 'stream open')
    h.socket.send(encodeFrame(3, KIND.RESET, 'cancelled'))
    await h.until(() => h.closed.includes('/api/event'), 'local request closed')
  } finally {
    await h.cleanup()
  }
})

test('closing the tunnel aborts every local request', async () => {
  const h = await harness((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(': hi\n\n')
  })
  try {
    h.request(1, 'GET', '/api/event')
    h.request(3, 'GET', '/api/event?x=1')
    await h.until(() => h.body(1).length > 0 && h.body(3).length > 0, 'both open')
    h.socket.close()
    await h.until(() => h.closed.length === 2, 'both local requests closed')
  } finally {
    await h.cleanup()
  }
})

test('WebSocket upgrade: local password, subprotocol, messages both ways, close', async () => {
  const got: string[] = []
  let localClose: number | undefined
  const h = await harness(
    (_req, res) => res.end('{}'),
    (ws) => {
      ws.on('message', (data: Buffer, binary: boolean) => {
        got.push(binary ? `bin:${data.length}` : data.toString())
        ws.send(binary ? data : `echo:${data.toString()}`, { binary })
      })
      ws.on('close', (code) => (localClose = code))
      ws.send('hello')
    },
  )
  try {
    h.request(1, 'GET', '/api/pty/pty_1/connect?ticket=t&cursor=0', {
      upgrade: true,
      headers: [
        ['sec-websocket-protocol', 'opencode.v1, other'],
        ['cookie', 'nope'],
      ],
    })
    await h.until(() => !!h.response(1), 'socket answered')
    assert.equal(h.response(1).status, 101)
    assert.deepEqual(h.response(1).headers, [['sec-websocket-protocol', 'opencode.v1']])
    const upgrade = h.seen.find((s) => s.method === 'UPGRADE')!
    assert.equal(upgrade.url, '/api/pty/pty_1/connect?ticket=t&cursor=0')
    assert.equal(upgrade.headers.cookie, undefined)
    const texts = () =>
      h
        .of(1)
        .filter((f) => f.kind === KIND.WS_TEXT)
        .map((f) => f.payload.toString())
    await h.until(() => texts().includes('hello'), 'local greeting arrives')

    h.socket.send(encodeFrame(1, KIND.WS_TEXT, 'ls'))
    h.socket.send(encodeFrame(1, KIND.WS_BINARY, Buffer.alloc(1000, 7)))
    await h.until(() => texts().includes('echo:ls'), 'echo arrives')
    await h.until(
      () => h.of(1).some((f) => f.kind === KIND.WS_BINARY && f.payload.length === 1000),
      'binary echo arrives',
    )
    assert.deepEqual(got, ['ls', 'bin:1000'])
    // Each message the local socket took is credited back.
    await h.until(
      () =>
        h
          .of(1)
          .filter((f) => f.kind === KIND.CREDIT)
          .reduce((n, f) => n + f.payload.readUInt32BE(0), 0) === 1002,
      'credits for both messages',
    )

    h.socket.send(encodeFrame(1, KIND.WS_CLOSE, Buffer.from([0x03, 0xe8, 0x62, 0x79, 0x65])))
    await h.until(() => h.of(1).some((f) => f.kind === KIND.WS_CLOSE), 'close echoed')
    const close = h.of(1).find((f) => f.kind === KIND.WS_CLOSE)!
    assert.equal(close.payload.readUInt16BE(0), 1000)
    await h.until(() => localClose === 1000, 'local socket closed')
  } finally {
    await h.cleanup()
  }
})

test('WebSocket upgrade refused locally comes back as the HTTP answer', async () => {
  const h = await harness(
    (_req, res) => res.end('{}'),
    () => undefined,
  )
  try {
    h.request(1, 'GET', '/api/pty/refuse/connect', { upgrade: true })
    await h.until(() => h.ended(1), 'answer complete')
    assert.equal(h.response(1).status, 404)
    assert.equal(h.body(1).toString(), '{"gone":true}')
    assert.equal(h.of(1).at(-1)?.kind, KIND.END)
  } finally {
    await h.cleanup()
  }
})

test('WebSocket: local messages beyond the window wait for credit', async () => {
  let local: WebSocket | undefined
  const h = await harness(
    (_req, res) => res.end('{}'),
    (ws) => (local = ws),
  )
  try {
    h.request(1, 'GET', '/api/pty/pty_2/connect', { upgrade: true })
    await h.until(() => h.response(1)?.status === 101 && !!local, 'connected')
    const chunk = Buffer.alloc(64 * 1024, 1)
    for (let i = 0; i < 8; i++) local!.send(chunk)
    const sent = () =>
      h
        .of(1)
        .filter((f) => f.kind === KIND.WS_BINARY)
        .reduce((n, f) => n + f.payload.length, 0)
    await h.until(() => sent() >= WINDOW, 'window filled')
    await sleep(200)
    assert.equal(sent(), WINDOW, 'nothing beyond the window without credit')
    h.socket.send(
      encodeFrame(
        1,
        KIND.CREDIT,
        (() => {
          const b = Buffer.alloc(4)
          b.writeUInt32BE(WINDOW, 0)
          return b
        })(),
      ),
    )
    await h.until(() => sent() === 8 * chunk.length, 'the rest after credit')
    // A RESET from the manager drops the local socket.
    const closed = new Promise((r) => local!.once('close', r))
    h.socket.send(encodeFrame(1, KIND.RESET, 'closed'))
    await closed
  } finally {
    await h.cleanup()
  }
})

test('a manager that names its window gets more in flight, up to the limit', async () => {
  for (const [window, expected] of [[BIG_WINDOW * 4, BIG_WINDOW], [undefined, WINDOW]] as const) {
    const h = await harness((_req, res) => res.end(Buffer.alloc(BIG_WINDOW * 2, 1)), undefined, window)
    try {
      assert.equal(h.upgrade.window, String(expected))
      h.request(1, 'GET', '/api/blob')
      await h.until(() => h.body(1).length > expected - MAX_DATA, 'window filled')
      await sleep(200)
      assert.ok(h.body(1).length <= expected && !h.ended(1), `stops at ${expected}`)
    } finally {
      await h.cleanup()
    }
  }
})
