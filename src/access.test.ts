import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Plugin } from '@opencode/plugin'
import { applyRule, McpAccess, parseRules } from './access.js'

type Server = { type: string; disabled?: boolean }

function editor(servers: Record<string, Server>) {
  return {
    get: (name: string) => servers[name],
    update: (name: string, update: (config: Server) => void) => update(servers[name]),
    remove: (name: string) => delete servers[name],
  }
}

test('rules hide, stop or start servers and leave the rest alone', () => {
  const servers: Record<string, Server> = {
    cammcp: { type: 'local' },
    docs: { type: 'remote', disabled: true },
    github: { type: 'remote' },
    untouched: { type: 'local', disabled: true },
  }
  applyRule(editor(servers), { cammcp: 'hidden', docs: 'on', github: 'off', missing: 'on' })
  assert.deepEqual(servers, {
    docs: { type: 'remote', disabled: false },
    github: { type: 'remote', disabled: true },
    untouched: { type: 'local', disabled: true },
  })
})

test('rejects malformed rules', () => {
  assert.deepEqual({ ...parseRules({ a: 'off' }) }, { a: 'off' })
  assert.equal(parseRules({ a: 'maybe' }), null)
  assert.equal(parseRules(['on']), null)
  assert.equal(parseRules({ ['x'.repeat(129)]: 'on' }), null)
})

test('saves rules and reloads only when they change', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'osb-access-'))
  const previous = process.env.OSB_ENROLLMENT_DIR
  process.env.OSB_ENROLLMENT_DIR = dir
  try {
    let reloads = 0
    const ctx = { mcp: { reload: async () => void reloads++ } } as unknown as Plugin.Context
    const access = new McpAccess('key')
    await access.update(ctx, { cammcp: 'hidden' })
    await access.update(ctx, { cammcp: 'hidden' })
    assert.equal(reloads, 1)
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'mcp-key.json'), 'utf8')), {
      cammcp: 'hidden',
    })
    await assert.rejects(access.update(ctx, { cammcp: 'gone' }))

    // A restarted process applies the saved rules before connecting.
    const restarted = new McpAccess('key')
    await restarted.load()
    let transform: ((e: ReturnType<typeof editor>) => void) | undefined
    await restarted.register({
      mcp: { transform: async (fn: typeof transform) => ((transform = fn), { dispose() {} }) },
    } as unknown as Plugin.Context)
    const servers: Record<string, Server> = { cammcp: { type: 'local' } }
    transform!(editor(servers))
    assert.deepEqual(servers, {})

    await access.update(ctx, {})
    assert.equal(reloads, 2)
  } finally {
    if (previous === undefined) delete process.env.OSB_ENROLLMENT_DIR
    else process.env.OSB_ENROLLMENT_DIR = previous
    await rm(dir, { recursive: true, force: true })
  }
})
