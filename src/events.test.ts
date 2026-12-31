import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Plugin } from '@opencode/plugin'
import { EventBatcher, SseParser, StatusFeed, followLocal, type LocalEvent } from './events.js'
import { callOpenCode } from './opencode-api.js'

test('SSE parser survives any chunk boundary and skips comments', () => {
  const text =
    ': heartbeat\n\ndata: {"type":"a","data":{"x":1}}\n\ndata: {"type":"b",\ndata: "data":{}}\r\n\r\ndata: nope\n\n'
  for (let size = 1; size <= text.length; size += 7) {
    const parser = new SseParser()
    const seen: string[] = []
    for (let i = 0; i < text.length; i += size)
      parser.push(text.slice(i, i + size), (e) => seen.push(e.type))
    assert.deepEqual(seen, ['a', 'b'], `chunk ${size}`)
  }
})

test('status feed coalesces per session and snapshots in full', async () => {
  const frames: any[] = []
  const feed = new StatusFeed((frame) => frames.push(frame), 20)
  feed.reset({
    active: { s1: { type: 'running' } },
    permissions: [{ id: 'p1', sessionID: 's1' }],
    forms: [],
  })
  assert.equal(frames[0].full, true)
  assert.deepEqual(frames[0].sessions[0].pending, { permissions: 1, forms: 0, inbox: 0 })
  assert.equal(frames[0].sessions[0].state, 'busy')

  const ev = (type: string, data: Record<string, unknown>): LocalEvent => ({ type, data })
  feed.apply(ev('permission.replied', { sessionID: 's1', requestID: 'p1' }))
  feed.apply(ev('session.renamed', { sessionID: 's1', title: 'Hi' }))
  feed.apply(ev('session.idle', { sessionID: 's1' }))
  feed.apply(ev('session.execution.started', { sessionID: 's2' }))
  feed.apply(ev('form.created', { form: { id: 'f1', sessionID: 's2' } }))
  feed.apply(ev('session.inbox.enqueued', { sessionID: 's2' }))
  feed.apply(ev('session.text.delta', { sessionID: 's2', delta: 'ignored' }))
  await new Promise((r) => setTimeout(r, 60))
  // s2 starting goes out at once (with s1's changes so far); the rest coalesces.
  assert.equal(frames.length, 3, 'start flush plus one coalesced flush')
  assert.equal(frames[1].sessions.find((s: any) => s.id === 's2').state, 'busy')
  const byId = Object.fromEntries(
    frames.slice(1).flatMap((f) => f.sessions).map((s: any) => [s.id, s]),
  )
  assert.equal(byId.s1.state, 'idle')
  assert.equal(byId.s1.title, 'Hi')
  assert.equal(byId.s1.pending.permissions, 0)
  assert.deepEqual(byId.s2.pending, { permissions: 0, forms: 1, inbox: 1 })
  feed.apply(ev('session.deleted', { sessionID: 's2' }))
  feed.flush()
  assert.deepEqual(frames.at(-1).removed, ['s2'])
  feed.stop()
})

test('event batcher filters, numbers, batches and reports gaps', async () => {
  const frames: any[] = []
  let pending = 0
  const batcher = new EventBatcher(
    (f) => frames.push(f),
    () => pending,
  )
  batcher.watched = new Set(['s1'])
  batcher.directories = new Set(['/p'])
  batcher.add({ type: 'session.text.delta', data: { sessionID: 's1', delta: 'a' } })
  batcher.add({ type: 'session.text.delta', data: { sessionID: 'other', delta: 'b' } })
  batcher.add({ type: 'filesystem.changed', location: { directory: '/p' }, data: {} })
  batcher.add({ type: 'filesystem.changed', location: { directory: '/q' }, data: {} })
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(frames.length, 1)
  assert.deepEqual(
    frames[0].events.map((e: any) => [e.type, e.seq]),
    [
      ['session.text.delta', 1],
      ['filesystem.changed', 2],
    ],
  )
  pending = 5 * 1024 * 1024
  batcher.add({ type: 'session.text.delta', data: { sessionID: 's1', delta: 'c' } })
  batcher.flush()
  assert.equal(frames.length, 1, 'no gap added while the queue is saturated')
  pending = 0
  batcher.flush()
  assert.deepEqual(frames.at(-1), { type: 'gap' }, 'one gap is sent on recovery')
  batcher.stop()
})

test('followLocal reconnects, reports reopen and sends repeated types', async () => {
  const urls: string[] = []
  let count = 0
  const server = createServer((req, res) => {
    urls.push(req.url ?? '')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: {"type":"session.idle","data":{"sessionID":"s${++count}"}}\n\n`)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const address = server.address()
  assert(address && typeof address !== 'string')
  const abort = new AbortController()
  const opens: boolean[] = []
  const events: string[] = []
  const done = followLocal(
    ['session.idle', 'session.status'],
    (e) => {
      events.push(String(e.data?.sessionID))
      if (events.length === 2) abort.abort()
    },
    abort.signal,
    (re) => opens.push(re),
    async () => ({ origin: `http://127.0.0.1:${address.port}`, password: 'p' }),
  )
  await done
  server.closeAllConnections()
  await new Promise<void>((r) => server.close(() => r()))
  assert.deepEqual(events, ['s1', 's2'])
  assert.deepEqual(opens, [false, true])
  assert.equal(urls[0], '/api/event?types=session.idle&types=session.status')
})

test('followLocal drops event types this OpenCode does not have', async () => {
  const urls: string[] = []
  const server = createServer((req, res) => {
    urls.push(req.url ?? '')
    if ((req.url ?? '').includes('types=session.updated')) {
      res.writeHead(400, { 'content-type': 'application/json' })
      return res.end('{"_tag":"InvalidRequestError","message":"Expected \\"session.idle\\" | ... (40 more chars)"}')
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"type":"session.idle","data":{"sessionID":"s1"}}\n\n')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const address = server.address()
  assert(address && typeof address !== 'string')
  const abort = new AbortController()
  const events: string[] = []
  await followLocal(
    ['session.idle', 'session.updated'],
    (e) => {
      events.push(String(e.data?.sessionID))
      abort.abort()
    },
    abort.signal,
    () => {},
    async () => ({ origin: `http://127.0.0.1:${address.port}`, password: 'p' }),
  )
  server.closeAllConnections()
  await new Promise<void>((r) => server.close(() => r()))
  assert.deepEqual(events, ['s1'])
  assert.equal(urls.at(-1), '/api/event?types=session.idle')
})

test('fs RPCs stay inside the session folder; attachments are bounded', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'osb-fs-'))
  const previous = process.env.XDG_STATE_HOME
  const project = join(root, 'project')
  const outside = join(root, 'outside')
  await mkdir(join(project, 'src'), { recursive: true })
  await mkdir(outside)
  await writeFile(join(project, 'src', 'a.txt'), 'hello')
  await writeFile(join(outside, 'secret.txt'), 'nope')
  let linked = true
  try {
    await symlink(outside, join(project, 'escape'), 'junction')
  } catch {
    linked = false
  }
  const seen: string[] = []
  const apiCalls: string[] = []
  const apiBodies: string[] = []
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    if (req.url === '/api/experimental/mcp/test/connect' && req.method === 'POST') {
      return res.writeHead(204).end()
    }
    if (req.url?.startsWith('/api/worktree') || req.url === '/openapi.json') {
      apiCalls.push(`${req.method} ${req.url} ${req.headers['x-opencode-directory'] ?? ''}`)
      if (req.method === 'DELETE') {
        let body = ''
        req.on('data', (chunk) => {
          body += String(chunk)
        })
        req.on('end', () => {
          apiBodies.push(body)
          res.writeHead(204).end()
        })
        return
      }
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ data: [{ directory: '/w' }] }))
    }
    if (req.url?.startsWith('/api/fs/list'))
      return res.end(JSON.stringify({ data: [{ path: 'src/a.txt', type: 'file' }] }))
    if (req.url?.includes('from=large')) {
      const patch = '\n?'.repeat(100_000)
      return res.end(
        JSON.stringify({
          data: Array.from({ length: 12 }, (_, index) => ({
            file: `file${index}`,
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch,
          })),
        }),
      )
    }
    if (req.url?.includes('/diff'))
      return res.end(
        JSON.stringify({
          data: [
            {
              file: 'a',
              status: 'modified',
              additions: 1,
              deletions: 0,
              patch: 'x'.repeat(300_000),
            },
          ],
        }),
      )
    res.statusCode = 404
    res.end('{}')
  })
  try {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const address = server.address()
    assert(address && typeof address !== 'string')
    process.env.XDG_STATE_HOME = root
    await mkdir(join(root, 'opencode'))
    await writeFile(
      join(root, 'opencode', 'service.json'),
      JSON.stringify({ pid: process.pid, url: `http://127.0.0.1:${address.port}`, password: 'p' }),
    )
    const prompts: any[] = []
    const ctx = {
      location: { directory: root },
      session: {
        get: async () => ({ id: 's1', location: { directory: project } }),
        prompt: async (input: unknown) => (prompts.push(input), { id: 'm' }),
      },
    } as unknown as Plugin.Context
    const call = (m: string, p: Record<string, unknown>) => callOpenCode(ctx, m, p)

    assert.deepEqual(await call('fs.read', { sessionID: 's1', path: 'src/a.txt' }), {
      path: 'src/a.txt',
      size: 5,
      binary: false,
      text: 'hello',
    })
    assert.equal(((await call('fs.list', { sessionID: 's1' })) as any[])[0].name, 'a.txt')
    for (const path of ['../outside/secret.txt', '/etc/passwd', 'C:/x', 'src/../../x'])
      await assert.rejects(call('fs.read', { sessionID: 's1', path }), /inside the session/)
    if (linked)
      await assert.rejects(
        call('fs.read', { sessionID: 's1', path: 'escape/secret.txt' }),
        /leaves the session/,
      )
    else t.diagnostic('symlinks unavailable; escape check skipped')

    const diff = (await call('sessions.diff', { sessionID: 's1' })) as any[]
    assert.equal(diff[0].patch.length, 256 * 1024)
    assert.equal(diff[0].more, true)
    const aggregate = (await call('sessions.diff', { sessionID: 's1', from: 'large' })) as object[]
    assert(Buffer.byteLength(JSON.stringify(aggregate)) < 1600 * 1024)
    assert(aggregate.length > 1)

    const data = Buffer.from('img').toString('base64')
    await call('sessions.prompt', {
      sessionID: 's1',
      text: 'look',
      attachments: [{ name: 'a.png', mime: 'image/png', data }],
    })
    assert.deepEqual(prompts[0].files, [{ uri: `data:image/png;base64,${data}`, name: 'a.png' }])
    await assert.rejects(
      call('sessions.prompt', {
        sessionID: 's1',
        text: 'x',
        attachments: [{ name: 'a', mime: 'application/x-sh', data }],
      }),
      /Invalid attachment/,
    )
    const big = 'A'.repeat(2 * 1024 * 1024)
    await assert.rejects(
      call('sessions.prompt', {
        sessionID: 's1',
        text: 'x',
        attachments: [{ name: 'a', mime: 'image/png', data: big }],
      }),
      /1.4 MiB/,
    )
    assert(!seen.some((s) => s.includes('secret')))

    // Generic API passthrough: JSON in and out, location header, blocked paths.
    const api = (await call('api.request', {
      method: 'GET',
      path: '/api/worktree',
      query: { limit: 5 },
      directory: project,
    })) as any
    assert.equal(api.status, 200)
    assert.deepEqual(api.data, { data: [{ directory: '/w' }] })
    assert.equal(apiCalls[0], `GET /api/worktree?limit=5 ${project}`)
    const remove = { projectID: 'p', directory: '/w', force: false }
    assert.deepEqual(
      await call('api.request', {
        method: 'DELETE',
        path: '/api/worktree',
        body: remove,
      }),
      { status: 204 },
    )
    assert.deepEqual(JSON.parse(apiBodies[0]), remove)
    assert.deepEqual(
      await call('api.request', {
        method: 'POST',
        path: '/api/experimental/mcp/test/connect',
      }),
      { status: 204 },
    )
    for (const path of [
      '/api/pair',
      '/auth/connect/x',
      '/api/debug/heap-dump',
      '/api/event',
      '/api/pty/p/connect',
      '/api/rpc/osbplugin/authorize',
      '/api/../x',
      '/api/session/%2e%2e/info',
      '/api/%70air',
      '/x',
    ])
      await assert.rejects(
        call('api.request', { method: 'GET', path }),
        /not available|live connection|Invalid API path/,
        path,
      )
    await assert.rejects(
      call('api.request', { method: 'TRACE', path: '/api/info' }),
      /Invalid method/,
    )
    assert.deepEqual(await call('api.spec', {}), { data: [{ directory: '/w' }] })

    // Pasted attachments carry their inline @name token.
    await call('sessions.prompt', {
      sessionID: 's1',
      text: 'see @image-1.png now',
      attachments: [{ name: 'image-1.png', mime: 'image/png', data, start: 4, end: 16 }],
    })
    assert.deepEqual(prompts.at(-1).files[0].mention, { start: 4, end: 16, text: '@image-1.png' })
    await assert.rejects(
      call('sessions.prompt', {
        sessionID: 's1',
        text: 'no token',
        attachments: [{ name: 'a.png', mime: 'image/png', data, start: 0, end: 3 }],
      }),
      /Invalid attachment mention/,
    )
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
    await rm(root, { recursive: true, force: true })
  }
})

test('status feed reports subagent parents from creation or a lookup', async () => {
  const frames: any[] = []
  const feed = new StatusFeed((frame) => frames.push(frame), 10, async (id) =>
    id === 'child2' ? 'root' : undefined,
  )
  const ev = (type: string, data: Record<string, unknown>): LocalEvent => ({ type, data })
  feed.apply(ev('session.created', { sessionID: 'child1', parentID: 'root', location: {} }))
  feed.apply(ev('session.execution.started', { sessionID: 'child2' }))
  await new Promise((r) => setTimeout(r, 40))
  const seen = Object.fromEntries(frames.flatMap((f) => f.sessions).map((s: any) => [s.id, s]))
  assert.equal(seen.child1.parent, 'root')
  assert.equal(seen.child2.parent, 'root')
  feed.stop()
})

test('status feed counts asks so an answer and a new ask in one flush still show', async () => {
  const frames: any[] = []
  const feed = new StatusFeed((frame) => frames.push(frame), 10)
  const ev = (type: string, data: Record<string, unknown>): LocalEvent => ({ type, data })
  feed.apply(ev('form.created', { form: { id: 'f1', sessionID: 's' } }))
  await new Promise((r) => setTimeout(r, 30))
  feed.apply(ev('form.replied', { id: 'f1', sessionID: 's' }))
  feed.apply(ev('form.created', { form: { id: 'f2', sessionID: 's' } }))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(frames.length, 2)
  assert.equal(frames[1].sessions[0].pending.forms, 1, 'same count as before')
  assert.deepEqual(frames[1].sessions[0].asked, { permissions: 0, forms: 2 })
  feed.stop()
})

test('status feed sends a run start at once so short runs are seen', async () => {
  const frames: any[] = []
  const feed = new StatusFeed((frame) => frames.push(frame), 50)
  const ev = (type: string, data: Record<string, unknown>): LocalEvent => ({ type, data })
  feed.apply(ev('session.execution.started', { sessionID: 's' }))
  feed.apply(ev('session.execution.succeeded', { sessionID: 's' }))
  await new Promise((r) => setTimeout(r, 80))
  assert.deepEqual(frames.map((f) => f.sessions[0].state), ['busy', 'idle'])
  feed.stop()
})

test('automatic titles reach known sessions only', async () => {
  const frames: any[] = []
  const feed = new StatusFeed((frame) => frames.push(frame), 10)
  feed.reset({ active: { s1: { type: 'running' } }, permissions: [], forms: [] })
  const ev = (type: string, data: Record<string, unknown>): LocalEvent => ({ type, data })
  feed.apply(ev('session.updated', { sessionID: 's1', info: { id: 's1', title: 'Fix the login bug' } }))
  feed.apply(ev('session.updated', { sessionID: 'other', info: { id: 'other', title: 'Not tracked' } }))
  await new Promise((r) => setTimeout(r, 40))
  const sent = frames.slice(1).flatMap((f) => f.sessions)
  assert.equal(sent.find((s: any) => s.id === 's1')?.title, 'Fix the login bug')
  assert.ok(!sent.some((s: any) => s.id === 'other'))
})
