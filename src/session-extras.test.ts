import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import type { Plugin } from '@opencode/plugin'
import { callOpenCode } from './opencode-api.js'

test('inbox, MCP, file search and @ mentions use the session directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osb-extras-'))
  const previous = process.env.XDG_STATE_HOME
  const seen: string[] = []
  const project = join(root, 'project')
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${req.headers['x-opencode-directory'] ?? '-'} ${body}`)
      res.setHeader('Content-Type', 'application/json')
      if (req.method !== 'GET') {
        res.statusCode = 204
        return res.end()
      }
      if (req.url?.startsWith('/api/session/s1/inbox'))
        return res.end(
          JSON.stringify({
            data: [
              {
                id: 'i1',
                type: 'user',
                delivery: 'queue',
                time: { created: 5 },
                payload: { text: 'later' },
              },
            ],
          }),
        )
      if (req.url?.startsWith('/api/fs/find'))
        return res.end(JSON.stringify({ data: [{ path: 'README.md', type: 'file' }] }))
      if (req.url === '/api/mcp')
        return res.end(
          JSON.stringify({
            data: [{ name: 'browse', status: { status: 'failed', error: 'boom' } }],
          }),
        )
      res.statusCode = 404
      res.end('{}')
    })
  })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address && typeof address !== 'string')
    process.env.XDG_STATE_HOME = root
    await mkdir(join(root, 'opencode'))
    await writeFile(
      join(root, 'opencode', 'service.json'),
      JSON.stringify({ pid: process.pid, url: `http://127.0.0.1:${address.port}`, password: 'p' }),
    )
    const prompts: unknown[] = []
    const ctx = {
      location: { directory: root },
      session: {
        get: async () => ({ id: 's1', location: { directory: project } }),
        prompt: async (input: unknown) => {
          prompts.push(input)
          return { id: 'm1' }
        },
      },
    } as unknown as Plugin.Context
    const call = (method: string, params: Record<string, unknown>) =>
      callOpenCode(ctx, method, params)

    assert.deepEqual(await call('sessions.inbox', { sessionID: 's1' }), [
      { id: 'i1', type: 'user', delivery: 'queue', created: 5, text: 'later' },
    ])
    await call('sessions.inbox.update', { sessionID: 's1', inboxID: 'i1', delivery: 'steer' })
    await call('sessions.inbox.cancel', { sessionID: 's1', inboxID: 'i1' })
    await assert.rejects(
      call('sessions.inbox.update', { sessionID: 's1', inboxID: 'i1', delivery: 'now' }),
    )
    assert.deepEqual(await call('files.find', { sessionID: 's1', query: 'read' }), [
      { path: 'README.md', type: 'file' },
    ])
    assert.deepEqual(await call('mcp.list', { sessionID: 's1' }), [
      { name: 'browse', status: 'failed', error: 'boom' },
    ])
    await call('mcp.connect', { sessionID: 's1', name: 'browse' })
    await call('mcp.disconnect', { sessionID: 's1', name: 'browse' })

    const text = '@README.md use @explorer and @codebase-design'
    await call('sessions.prompt', {
      sessionID: 's1',
      text,
      delivery: 'queue',
      files: [{ path: 'README.md', start: 0, end: 10 }],
      agents: [{ name: 'explorer', start: 15, end: 24 }],
      skills: [{ id: 'skill-1', start: 29, end: 45 }],
    })
    assert.deepEqual(prompts.at(-1), {
      sessionID: 's1',
      text,
      delivery: 'queue',
      files: [
        {
          uri: pathToFileURL(join(project, 'README.md')).href,
          name: 'README.md',
          mention: { start: 0, end: 10, text: '@README.md' },
        },
      ],
      agents: [{ name: 'explorer', mention: { start: 15, end: 24, text: '@explorer' } }],
      skills: [{ id: 'skill-1', mention: { start: 29, end: 45, text: '@codebase-design' } }],
    })
    await assert.rejects(
      call('sessions.prompt', {
        sessionID: 's1',
        text,
        files: [{ path: '../x', start: 0, end: 10 }],
      }),
    )
    await assert.rejects(
      call('sessions.prompt', { sessionID: 's1', text, agents: [{ name: 'x', start: 1, end: 3 }] }),
    )

    const dir = project
    assert.deepEqual(seen, [
      'GET /api/session/s1/inbox - ',
      'PATCH /api/session/s1/inbox/i1 - {"delivery":"steer"}',
      'DELETE /api/session/s1/inbox/i1 - ',
      `GET /api/fs/find?query=read&limit=30 ${dir} `,
      `GET /api/mcp ${dir} `,
      `POST /api/experimental/mcp/browse/connect ${dir} `,
      `POST /api/experimental/mcp/browse/disconnect ${dir} `,
    ])
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
