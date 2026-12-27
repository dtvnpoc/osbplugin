import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Plugin } from '@opencode/plugin'
import { registerAutoApprove } from './auto-approve.js'
import { callOpenCode } from './opencode-api.js'

type Info = { id: string; parentID?: string; metadata?: Record<string, unknown>; location: { directory: string }; time?: unknown; tokens?: unknown; cost?: number }
const BASE = { time: { created: 1, updated: 1 }, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }

function fakeContext(sessions: Map<string, Info>) {
  const replies: unknown[] = []
  const updates: unknown[] = []
  let hook: ((input: any) => Promise<void>) | undefined
  const ctx = {
    location: { directory: '/p' },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = sessions.get(sessionID)
        if (!info) throw new Error('not found')
        return info
      },
      update: async (input: { sessionID: string; metadata: Record<string, unknown> }) => {
        updates.push(input)
        sessions.get(input.sessionID)!.metadata = input.metadata
      },
    },
    permission: {
      hook: async (_name: string, callback: (input: any) => Promise<void>) => {
        hook = callback
        return { dispose: async () => undefined }
      },
      reply: async (input: unknown) => void replies.push(input),
      list: async () => [],
    },
  } as unknown as Plugin.Context
  return { ctx, replies, updates, evaluate: (input: any) => hook!(input) }
}

test('auto-approve allows asks in the flagged session tree only, never denies', async () => {
  const sessions = new Map<string, Info>([
    ['root', { id: 'root', metadata: { osbAutoApprove: true }, location: { directory: '/p' }, ...BASE }],
    ['sub', { id: 'sub', parentID: 'root', location: { directory: '/p' }, ...BASE }],
    ['subsub', { id: 'subsub', parentID: 'sub', location: { directory: '/p' }, ...BASE }],
    ['other', { id: 'other', location: { directory: '/p' }, ...BASE }],
  ])
  const { ctx, evaluate } = fakeContext(sessions)
  await registerAutoApprove(ctx)
  const run = async (sessionID: string, effect: string) => {
    const input = { sessionID, action: 'bash', resources: ['ls'], effect }
    await evaluate(input)
    return input.effect
  }
  assert.equal(await run('root', 'ask'), 'allow')
  assert.equal(await run('subsub', 'ask'), 'allow', 'a subagent of a subagent')
  assert.equal(await run('other', 'ask'), 'ask')
  assert.equal(await run('root', 'deny'), 'deny', 'deny rules stay')
  assert.equal(await run('missing', 'ask'), 'ask')
})

test('permissions.list covers subagents; reply and autoApprove target the right session', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'osb-auto-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pending = [
    { id: 'per_a', sessionID: 'root', action: 'edit', resources: ['a'] },
    { id: 'per_b', sessionID: 'sub', action: 'bash', resources: ['ls'], message: 'why' },
    { id: 'per_c', sessionID: 'other', action: 'bash', resources: ['rm'] },
  ]
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/permission/request')) {
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ data: pending }))
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const address = server.address()
  assert(address && typeof address !== 'string')
  const before = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = root
  t.after(() => {
    process.env.XDG_STATE_HOME = before
  })
  await mkdir(join(root, 'opencode'))
  await writeFile(
    join(root, 'opencode', 'service.json'),
    JSON.stringify({ pid: process.pid, url: `http://127.0.0.1:${address.port}`, password: 'p' }),
  )

  const sessions = new Map<string, Info>([
    ['root', { id: 'root', metadata: { keep: 1 }, location: { directory: '/p' }, ...BASE }],
    ['sub', { id: 'sub', parentID: 'root', location: { directory: '/p' }, ...BASE }],
    ['other', { id: 'other', location: { directory: '/p' }, ...BASE }],
  ])
  const { ctx, replies, updates } = fakeContext(sessions)
  const call = (m: string, p: Record<string, unknown>) => callOpenCode(ctx, m, p)

  const listed = (await call('permissions.list', { sessionID: 'root' })) as any[]
  assert.deepEqual(
    listed.map((p) => [p.id, p.sessionID]),
    [
      ['per_a', 'root'],
      ['per_b', 'sub'],
    ],
  )
  assert.equal(listed[1].message, 'why')

  await call('permissions.reply', { sessionID: 'root', requestID: 'per_b', decision: 'once' })
  assert.deepEqual(replies.at(-1), { sessionID: 'sub', requestID: 'per_b', decision: 'once' })

  assert.equal(((await call('sessions.get', { sessionID: 'sub' })) as any).autoApprove, false)
  // Turned on from a subagent: the root is marked, other metadata kept, waiting asks answered.
  const on = (await call('sessions.autoApprove', { sessionID: 'sub', on: true })) as any
  assert.deepEqual(on, { autoApprove: true, rootID: 'root', approved: 2 })
  assert.deepEqual(updates.at(-1), { sessionID: 'root', metadata: { keep: 1, osbAutoApprove: true } })
  assert.equal(((await call('sessions.get', { sessionID: 'sub' })) as any).autoApprove, true)
  assert.ok(!replies.some((r: any) => r.requestID === 'per_c'), 'another tree is left alone')

  await call('sessions.autoApprove', { sessionID: 'root', on: false })
  assert.deepEqual(updates.at(-1), { sessionID: 'root', metadata: { keep: 1 } })
  await assert.rejects(call('sessions.autoApprove', { sessionID: 'root', on: 'yes' }), /Invalid on/)
})
