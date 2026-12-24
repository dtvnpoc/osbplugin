import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Plugin } from '@opencode/plugin'
import { callOpenCode } from './opencode-api.js'

const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')

test('goals use OpenCode /goal and user attachments are listed and previewable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osb-goal-'))
  const previous = process.env.XDG_STATE_HOME
  const project = join(root, 'project')
  const seen: string[] = []
  let goal: Record<string, unknown> | null = {
    id: 'g1',
    objective: 'Ship the release',
    status: 'active',
    reason: 'Tests still fail',
    rounds: 2,
    maxRounds: 50,
    boot: 'b',
    updatedAt: 1700,
  }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${req.headers['x-opencode-directory'] ?? '-'} ${body}`)
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/api/rpc/opencode.goal/get') return res.end(JSON.stringify({ output: goal }))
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
    const commands: unknown[] = []
    const user = {
      type: 'user',
      id: 'm1',
      time: { created: 1 },
      text: 'look',
      files: [
        { name: 'shot.png', mime: 'image/png', data: PNG, source: { type: 'inline' } },
        { name: 'notes.txt', mime: 'text/plain', data: 'aGk=', source: { type: 'inline' } },
        {
          name: 'big.png',
          mime: 'image/png',
          data: 'A'.repeat(1_500_000),
          source: { type: 'inline' },
        },
        { mime: 'image/jpeg', data: '', source: { type: 'uri', uri: 'file:///etc/x.jpg' } },
      ],
    }
    const ctx = {
      location: { directory: root },
      session: {
        get: async () => ({ id: 's1', location: { directory: project } }),
        context: async () => [user],
        command: async (input: { text: string }) => {
          commands.push(input)
          if (input.text === 'clear') goal = null
          else if (input.text === 'pause' && goal)
            goal = { ...goal, status: 'paused', reason: undefined }
        },
      },
    } as unknown as Plugin.Context
    const call = (method: string, params: Record<string, unknown>) =>
      callOpenCode(ctx, method, params)

    // goal.get projects OpenCode's state and drops internal fields.
    assert.deepEqual(await call('goal.get', { sessionID: 's1' }), {
      goal: {
        objective: 'Ship the release',
        status: 'active',
        reason: 'Tests still fail',
        rounds: 2,
        maxRounds: 50,
        updatedAt: 1700,
      },
    })
    // goal.set runs /goal, then reads the new state back.
    const paused = (await call('goal.set', { sessionID: 's1', action: 'pause' })) as {
      goal: { status: string; reason?: string }
    }
    assert.equal(paused.goal.status, 'paused')
    assert.equal(paused.goal.reason, undefined)
    // Already paused (say, by OpenCode's reviewer): no command, no error.
    const again = (await call('goal.set', { sessionID: 's1', action: 'pause' })) as {
      goal: { status: string }
    }
    assert.equal(again.goal.status, 'paused')
    await call('goal.set', { sessionID: 's1', action: 'set', objective: 'New aim' })
    assert.deepEqual(await call('goal.set', { sessionID: 's1', action: 'clear' }), { goal: null })
    // Nothing left to clear or resume.
    assert.deepEqual(await call('goal.set', { sessionID: 's1', action: 'clear' }), { goal: null })
    assert.deepEqual(await call('goal.set', { sessionID: 's1', action: 'resume' }), { goal: null })
    assert.deepEqual(commands, [
      { sessionID: 's1', name: 'goal', text: 'pause' },
      { sessionID: 's1', name: 'goal', text: 'New aim' },
      { sessionID: 's1', name: 'goal', text: 'clear' },
    ])
    await assert.rejects(call('goal.set', { sessionID: 's1', action: 'set' }))
    await assert.rejects(call('goal.set', { sessionID: 's1', action: 'done' }))
    assert(seen.every((line) => line.includes(` ${project} `)))

    // User messages list their files and keep the text lines for old managers.
    const [message] = (await call('sessions.messages', { sessionID: 's1' })) as Record<
      string,
      unknown
    >[]
    assert.equal(
      message.text,
      'look\n[file: shot.png]\n[file: notes.txt]\n[file: big.png]\n[file: image/jpeg]',
    )
    assert.deepEqual(message.files, [
      { name: 'shot.png', mime: 'image/png' },
      { name: 'notes.txt', mime: 'text/plain' },
      { name: 'big.png', mime: 'image/png' },
      { name: 'image/jpeg', mime: 'image/jpeg' },
    ])

    // Only small inline images are served.
    assert.deepEqual(
      await call('sessions.attachment', { sessionID: 's1', messageID: 'm1', index: 0 }),
      { mime: 'image/png', base64: PNG },
    )
    for (const index of [1, 2, 3, 4]) {
      await assert.rejects(call('sessions.attachment', { sessionID: 's1', messageID: 'm1', index }))
    }
    await assert.rejects(
      call('sessions.attachment', { sessionID: 's1', messageID: 'nope', index: 0 }),
    )
    await assert.rejects(
      call('sessions.attachment', { sessionID: 's1', messageID: 'm1', index: 1.5 }),
    )
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
