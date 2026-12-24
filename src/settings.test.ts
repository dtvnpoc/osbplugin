import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile, mkdir, link } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { Plugin } from '@opencode/plugin'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  isSafeConfigPath,
  writeManagedFile,
  scan,
  readPaths,
  fileEntry,
  applyManagedSettings,
  digest,
  splitRuntimeMcp,
  withRuntimeMcp,
} from './settings.js'
import { McpAccess } from './access.js'

test('accepts only safe paths inside the config root', () => {
  assert.equal(isSafeConfigPath('opencode.json'), true)
  assert.equal(isSafeConfigPath('plugins/oh-my-opencode-slim.json'), true)
  assert.equal(isSafeConfigPath('../auth.json'), false)
  assert.equal(isSafeConfigPath('auth.json'), false)
  assert.equal(isSafeConfigPath('osb-token.json'), false)
  assert.equal(isSafeConfigPath('folder\\file.json'), false)
})

test('preserves the bridge plugin and backs up opencode config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osbplugin-'))
  const previous = process.env.OSB_ENROLLMENT_DIR
  process.env.OSB_ENROLLMENT_DIR = join(root, '.enroll')
  try {
    await writeFile(
      join(root, 'opencode.json'),
      JSON.stringify({
        plugins: [{ package: 'osbplugin', options: { host: 'https://example.com' } }],
      }),
    )

    await writeManagedFile(
      root,
      'opencode.json',
      JSON.stringify({ model: 'test/model', plugins: ['other'] }),
    )

    const saved = JSON.parse(await readFile(join(root, 'opencode.json'), 'utf8'))
    assert.equal(saved.model, 'test/model')
    assert.deepEqual(saved.plugins, [
      'other',
      { package: 'osbplugin', options: { host: 'https://example.com' } },
    ])
  } finally {
    if (previous === undefined) delete process.env.OSB_ENROLLMENT_DIR
    else process.env.OSB_ENROLLMENT_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses to write through a symlinked directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'osbplugin-'))
  const outside = await mkdtemp(join(tmpdir(), 'osbplugin-outside-'))
  try {
    try {
      await symlink(outside, join(root, 'plugins'), 'junction')
    } catch {
      t.skip('symlinks are unavailable')
      return
    }
    await assert.rejects(writeManagedFile(root, 'plugins/config.json', '{}'), /unsafe/)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('scan/read binary and path exclusions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osb-scan-'))
  try {
    await mkdir(join(root, 'skills'))
    await writeFile(join(root, 'skills', 'file.bin'), Buffer.from([255, 0, 1]))
    await writeFile(join(root, 'skills', '.env'), 'fake')
    await writeFile(join(root, 'skills', 'auth.json'), 'fake')
    await writeFile(join(root, 'skills', 'service.json'), 'fake')
    await link(join(root, 'skills', 'file.bin'), join(root, 'skills', 'linked.bin'))
    await writeFile(join(root, 'skills', 'plain.md'), 'hello')
    assert.equal(isSafeConfigPath('skills/con.txt'), false)
    assert.equal(isSafeConfigPath('skills/.env'), false)
    assert.deepEqual(
      (await scan(root, ['skills/**'])).files.map((f) => f.path),
      ['skills/plain.md'],
    )
    await rm(join(root, 'skills', 'linked.bin'))
    assert.equal((await readPaths(root, ['skills/file.bin'])).files[0].binary, true)
    await assert.rejects(readPaths(root, ['skills/.env']))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('manifest conflicts require exact raw hash and scoped records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osb-manifest-'))
  const oldDir = process.env.OSB_ENROLLMENT_DIR
  const content = Buffer.from('manager content')
  let downloads = 0
  const server = createServer((req, res) => {
    downloads++
    assert.equal(req.url, `/api/sync/blobs/${digest(content)}`)
    res.end(content)
  })
  try {
    process.env.OSB_ENROLLMENT_DIR = join(root, 'records')
    const config = join(root, 'config')
    await mkdir(config)
    await writeFile(join(config, 'AGENTS.md'), 'local')
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const address = server.address()
    assert(address && typeof address !== 'string')
    const enrollment = {
      host: `http://127.0.0.1:${address.port}`,
      token: 'fake',
      clientId: 'fake',
      location: root,
    }
    const domain = { reload: async () => {} }
    const ctx = {
      skill: domain,
      agent: domain,
      command: domain,
      mcp: domain,
      provider: domain,
      model: domain,
    } as unknown as Plugin.Context
    const frame = {
      revision: 1,
      patterns: ['AGENTS.md'],
      files: [fileEntry('AGENTS.md', content)],
      force: [{ path: 'AGENTS.md', sha256: digest('stale') }],
    }
    assert.equal(
      (await applyManagedSettings(ctx, config, frame, enrollment, false)).conflicts.length,
      1,
    )
    frame.force[0].sha256 = digest('local')
    assert.equal(
      (await applyManagedSettings(ctx, config, frame, enrollment, false)).conflicts.length,
      0,
    )
    assert.deepEqual(await readFile(join(config, 'AGENTS.md')), content)
    const count = downloads
    assert.equal((await applyManagedSettings(ctx, config, frame, enrollment, false)).error, null)
    assert.equal(downloads, count)
    await writeFile(join(config, 'AGENTS.md'), 'edited')
    assert.equal(
      (await applyManagedSettings(ctx, config, { ...frame, files: [] }, enrollment, false))
        .conflicts.length,
      1,
    )
  } finally {
    if (oldDir === undefined) delete process.env.OSB_ENROLLMENT_DIR
    else process.env.OSB_ENROLLMENT_DIR = oldDir
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
    await rm(root, { recursive: true, force: true })
  }
})

test('canonical main config uses the existing local JSONC filename', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osb-canonical-'))
  const oldDir = process.env.OSB_ENROLLMENT_DIR
  const bytes = Buffer.from('{"model":"test/new","plugins":["other"]}')
  const server = createServer((_req, res) => res.end(bytes))
  try {
    process.env.OSB_ENROLLMENT_DIR = join(root, 'records')
    const config = join(root, 'config')
    await mkdir(config)
    const jsonc = join(config, 'opencode.jsonc')
    const old =
      '// local comment\n{"plugins":[{"package":"osbplugin","options":{"host":"https://example.com"}}],"model":"test/old",}'
    await writeFile(jsonc, old)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const address = server.address()
    assert(address && typeof address !== 'string')
    const enrollment = {
      host: `http://127.0.0.1:${address.port}`,
      token: 'fake',
      clientId: 'fake',
      location: root,
    }
    const domain = { reload: async () => {} }
    const ctx = {
      skill: domain,
      agent: domain,
      command: domain,
      mcp: domain,
      provider: domain,
      model: domain,
    } as unknown as Plugin.Context
    const frame = {
      revision: 1,
      patterns: ['opencode.json', 'opencode.jsonc'],
      files: [fileEntry('opencode.json', bytes)],
    }
    const result = await applyManagedSettings(ctx, config, frame, enrollment, false)
    assert.equal(result.error, null)
    assert.equal(result.conflicts[0].path, 'opencode.jsonc')
    assert.equal(result.conflicts[0].sha256, digest(old))
    const applied = await applyManagedSettings(
      ctx,
      config,
      { ...frame, force: result.conflicts },
      enrollment,
      false,
    )
    assert.equal(applied.error, null)
    assert.deepEqual(applied.conflicts, [])
    const saved = JSON.parse(await readFile(jsonc, 'utf8'))
    assert.equal(saved.model, 'test/new')
    assert.equal(saved.plugins[1].package, 'osbplugin')
    await assert.rejects(readFile(join(config, 'opencode.json')), { code: 'ENOENT' })
    assert.equal((await applyManagedSettings(ctx, config, frame, enrollment, false)).error, null)
  } finally {
    if (oldDir === undefined) delete process.env.OSB_ENROLLMENT_DIR
    else process.env.OSB_ENROLLMENT_DIR = oldDir
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
    await rm(root, { recursive: true, force: true })
  }
})

test('synced MCP servers stay out of the config file and are added at runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osb-runtime-mcp-'))
  const oldDir = process.env.OSB_ENROLLMENT_DIR
  const oldKey = process.env.OSB_TEST_MCP_KEY
  const synced = {
    model: 'test/model',
    mcp: {
      timeout: { startup: 5000 },
      servers: {
        docs: {
          type: 'remote',
          url: 'https://mcp.example.test',
          headers: { Authorization: '{env:OSB_TEST_MCP_KEY}' },
        },
        local: { type: 'local', command: ['node', 'server.js'] },
      },
    },
  }
  const bytes = Buffer.from(JSON.stringify(synced))
  const server = createServer((_req, res) => res.end(bytes))
  try {
    process.env.OSB_ENROLLMENT_DIR = join(root, 'records')
    process.env.OSB_TEST_MCP_KEY = 'Bearer resolved'
    const config = join(root, 'config')
    await mkdir(config)
    await writeFile(
      join(config, 'opencode.json'),
      JSON.stringify({
        model: 'old',
        mcp: { servers: { docs: { type: 'remote', url: 'https://old.example.test' } } },
      }),
    )
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const address = server.address()
    assert(address && typeof address !== 'string')
    const enrollment = {
      host: `http://127.0.0.1:${address.port}`,
      token: 'fake',
      clientId: 'fake',
      location: root,
    }
    let mcpReloads = 0
    let otherReloads = 0
    const domain = { reload: async () => void otherReloads++ }
    let transform: ((editor: unknown) => void) | undefined
    const ctx = {
      skill: domain,
      agent: domain,
      command: domain,
      provider: domain,
      model: domain,
      mcp: {
        reload: async () => void mcpReloads++,
        transform: async (fn: typeof transform) => ((transform = fn), { dispose() {} }),
      },
    } as unknown as Plugin.Context
    const access = new McpAccess('key', config)
    await access.register(ctx)
    const frame = {
      revision: 1,
      patterns: ['opencode.json'],
      files: [fileEntry('opencode.json', bytes)],
      force: [
        { path: 'opencode.json', sha256: digest(await readFile(join(config, 'opencode.json'))) },
      ],
    }
    const options = {
      mcp: (value: Parameters<typeof access.setServers>[0]) => access.setServers(value),
    }
    const result = await applyManagedSettings(ctx, config, frame, enrollment, false, options)
    assert.deepEqual(result, { error: null, conflicts: [] })
    const written = JSON.parse(await readFile(join(config, 'opencode.json'), 'utf8'))
    // The global timeout stays: it also applies to servers in other config files.
    assert.deepEqual(written, { model: 'test/model', mcp: { timeout: { startup: 5000 } } })
    assert.equal(mcpReloads, 1)

    // The transform adds resolved servers; a project server of the same name keeps precedence.
    const servers: Record<string, Record<string, unknown>> = {
      local: { type: 'local', command: ['project'] },
    }
    transform!({
      get: (name: string) => servers[name],
      set: (name: string, value: Record<string, unknown>) => void (servers[name] = value),
      update: () => {},
      remove: (name: string) => void delete servers[name],
    })
    assert.deepEqual(servers, {
      local: { type: 'local', command: ['project'] },
      docs: {
        type: 'remote',
        url: 'https://mcp.example.test',
        headers: { Authorization: 'Bearer resolved' },
        timeout: { startup: 5000 },
      },
    })

    // A pull shows the servers again, with the unresolved variable instead of the secret.
    const view = (path: string, data: Buffer) => withRuntimeMcp(path, data, access.servers())
    const [read] = (await readPaths(config, ['opencode.json'], view)).files
    const shown = JSON.parse(Buffer.from(read.base64, 'base64').toString())
    assert.equal(shown.mcp.servers.docs.headers.Authorization, '{env:OSB_TEST_MCP_KEY}')
    assert.deepEqual(Object.keys(shown.mcp.servers).sort(), ['docs', 'local'])

    // Applying the same revision again changes nothing and does not restart MCP.
    const again = await applyManagedSettings(ctx, config, frame, enrollment, false, options)
    assert.deepEqual(again, { error: null, conflicts: [] })
    assert.equal(mcpReloads, 1)

    // A local edit conflicts. The conflict and the reviewed digest use the file as the
    // manager reads it, runtime servers included, so "Use manager copy" can resolve it.
    await writeFile(join(config, 'opencode.json'), JSON.stringify({ model: 'edited' }))
    const viewed = { ...options, view }
    const edited = await applyManagedSettings(
      ctx,
      config,
      { ...frame, revision: 3, force: [] },
      enrollment,
      false,
      viewed,
    )
    assert.equal(edited.conflicts.length, 1)
    const [reviewed] = (await readPaths(config, ['opencode.json'], view)).files
    assert.equal(edited.conflicts[0].sha256, reviewed.sha256)
    const resolved = await applyManagedSettings(
      ctx,
      config,
      { ...frame, revision: 4, force: [{ path: 'opencode.json', sha256: reviewed.sha256 }] },
      enrollment,
      false,
      viewed,
    )
    assert.deepEqual(resolved, { error: null, conflicts: [] })
    assert.equal(
      JSON.parse(await readFile(join(config, 'opencode.json'), 'utf8')).model,
      'test/model',
    )
    // Rewriting the file reloads every domain, MCP included.
    assert.equal(mcpReloads, 2)

    // A restart restores the servers before the manager connects.
    const restarted = new McpAccess('key', config)
    await restarted.load()
    assert.deepEqual(Object.keys(restarted.servers()).sort(), ['docs', 'local'])

    // Removing the main config from sync stops its runtime servers.
    await applyManagedSettings(
      ctx,
      config,
      { revision: 2, patterns: [], files: [] },
      enrollment,
      false,
      options,
    )
    assert.deepEqual(Object.keys(access.servers()), [])
    assert.equal(mcpReloads, 3)
  } finally {
    if (oldDir === undefined) delete process.env.OSB_ENROLLMENT_DIR
    else process.env.OSB_ENROLLMENT_DIR = oldDir
    if (oldKey === undefined) delete process.env.OSB_TEST_MCP_KEY
    else process.env.OSB_TEST_MCP_KEY = oldKey
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
    await rm(root, { recursive: true, force: true })
  }
})

test('malformed synced MCP servers stay in the file for OpenCode to report', async () => {
  const bytes = Buffer.from('{"mcp":{"servers":{"bad":{"type":"remote"}}}}')
  assert.equal(splitRuntimeMcp('opencode.json', bytes), null)
  assert.deepEqual(splitRuntimeMcp('opencode.json', Buffer.from('{"model":"m"}'))?.mcp, {
    servers: {},
  })
  assert.equal(splitRuntimeMcp('AGENTS.md', bytes), null)
})
