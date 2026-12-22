import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { Plugin } from '@opencode/plugin'
import {
  applyCredentials,
  pullCredentials,
  authOptedIn,
  type Credential,
  type CredentialRecord,
} from './sync-auth.js'
import { digest } from './settings.js'

const ctx = {
  integration: { get: async () => ({ data: { name: 'Test' } }) },
  provider: { reload: async () => {} },
  mcp: { reload: async () => {} },
} as unknown as Plugin.Context
const key = (id: string, value: string): Credential => ({
  id,
  integrationID: 'test',
  label: 'Fake',
  active: true,
  value: { type: 'key', key: value, metadata: { b: 2, a: { z: 1, y: 2 } } },
})
test('explicit origin opt-in and safe 2.6.7 credential operations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osb-auth-test-'))
  const env = { ...process.env }
  const local = new Map<string, Credential>()
  const calls: string[] = []
  let failCreate = false
  const server = createServer(async (req, res) => {
    assert.equal(
      req.headers.authorization,
      `Basic ${Buffer.from('opencode:fake-password').toString('base64')}`,
    )
    const method = req.method!,
      url = req.url!
    calls.push(method)
    if (method === 'GET') {
      res.end(JSON.stringify({ data: [...local.values()] }))
      return
    }
    if (method === 'POST') {
      let data = ''
      for await (const chunk of req) data += chunk
      if (failCreate) {
        res.statusCode = 409
        res.end()
        return
      }
      const c = JSON.parse(data)
      if (c.activate)
        for (const v of local.values()) if (v.integrationID === c.integrationID) v.active = false
      local.set(c.id, {
        id: c.id,
        integrationID: c.integrationID,
        label: c.label,
        active: c.activate,
        value: c.value,
      })
      res.end('{}')
      return
    }
    if (method === 'DELETE') {
      local.delete(decodeURIComponent(url.split('/').at(-1)!))
      res.end()
      return
    }
    res.statusCode = 404
    res.end()
  })
  try {
    process.env.XDG_STATE_HOME = root
    process.env.OSB_ENROLLMENT_DIR = root
    delete process.env.OSB_SYNC_AUTH
    const host = 'https://example.com'
    assert.equal(await authOptedIn(host, true), false)
    await writeFile(join(root, `sync-auth-${digest(host)}.json`), JSON.stringify({ origin: host }))
    assert.equal(await authOptedIn(host, false), false)
    assert.equal(await authOptedIn(host + '/', true), true)
    assert.equal(await authOptedIn('https://other.example', true), false)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const address = server.address()
    assert(address && typeof address !== 'string')
    await mkdir(join(root, 'opencode'))
    await writeFile(
      join(root, 'opencode', 'service.json'),
      JSON.stringify({
        pid: process.pid,
        url: `http://127.0.0.1:${address.port}`,
        password: 'fake-password',
      }),
    )
    local.set('cred_unrelated', key('cred_unrelated', 'unrelated'))
    const records: Record<string, CredentialRecord> = {}
    const incoming = key('cred_managed', 'first')
    assert.equal(await applyCredentials(ctx, [incoming], records), null)
    assert.equal(local.get('cred_unrelated')?.active, true)
    const shuffled = {
      ...incoming,
      value: { metadata: { a: { y: 2, z: 1 }, b: 2 }, key: 'first', type: 'key' },
    }
    calls.length = 0
    assert.equal(await applyCredentials(ctx, [shuffled], records), null)
    assert.deepEqual(calls, ['GET'])
    failCreate = true
    calls.length = 0
    assert.equal(
      await applyCredentials(ctx, [key('cred_managed', 'second')], records),
      'credentials_failed',
    )
    assert(!calls.includes('DELETE'))
    assert.equal(local.get('cred_managed')?.value.key, 'first')
    failCreate = false
    calls.length = 0
    assert.equal(await applyCredentials(ctx, [key('cred_managed', 'second')], records), null)
    assert(calls.indexOf('POST') < calls.indexOf('DELETE'))
    assert.equal(local.has('cred_managed'), false)
    assert.equal(local.get('cred_unrelated')?.active, true)
    const alias = records.cred_managed.localID!
    assert.equal(local.get(alias)?.value.key, 'second')
    assert(
      (await pullCredentials(ctx, records)).credentials.some(
        (c) => c.id === 'cred_managed' && c.value.key === 'second',
      ),
    )
    const oauth: Credential = {
      id: 'cred_oauth',
      integrationID: 'oauth',
      label: 'Test',
      active: true,
      value: { type: 'oauth', methodID: 'fake', access: 'fake', refresh: 'fake', expires: 42 },
    }
    assert.equal(await applyCredentials(ctx, [key('cred_managed', 'second'), oauth], records), null)
    calls.length = 0
    assert.equal(
      await applyCredentials(
        ctx,
        [key('cred_managed', 'second'), { ...oauth, value: { ...oauth.value, expires: 43 } }],
        records,
      ),
      'credentials_failed',
    )
    assert(!calls.includes('DELETE'))
    calls.length = 0
    const external: Credential = {
      ...oauth,
      id: 'cred_external',
      integrationID: 'external',
      value: { type: 'external', methodID: 'fake' },
    }
    assert.equal(
      await applyCredentials(ctx, [key('cred_managed', 'second'), oauth, external], records),
      null,
    )
    local.get(alias)!.value.key = 'locally edited fake key'
    calls.length = 0
    assert.equal(await applyCredentials(ctx, [], records), null)
    assert(!calls.includes('DELETE'))
    assert(local.has(oauth.id))
    assert(local.has(external.id))
    assert.equal(local.get(alias)?.value.key, 'locally edited fake key')
    assert.deepEqual(records, {})
    assert.equal(await applyCredentials(ctx, [], records), null)
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
    await rm(root, { recursive: true, force: true })
  }
})
