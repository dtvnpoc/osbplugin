import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Plugin } from '@opencode/plugin'
import { callOpenCode } from './opencode-api.js'

test('projects.add opens existing folders and only creates folders when requested', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osb-projects-'))
  const previous = process.env.XDG_STATE_HOME
  const requested: string[] = []
  const server = createServer((req, res) => {
    assert.equal(req.url, '/api/location')
    assert.equal(
      req.headers.authorization,
      'Basic ' + Buffer.from('opencode:fixture').toString('base64'),
    )
    const directory = req.headers['x-opencode-directory'] as string
    requested.push(directory)
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ directory, project: { id: directory, canonical: directory } }))
  })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address && typeof address !== 'string')
    process.env.XDG_STATE_HOME = root
    await mkdir(join(root, 'opencode'))
    await writeFile(
      join(root, 'opencode', 'service.json'),
      JSON.stringify({
        pid: process.pid,
        url: `http://127.0.0.1:${address.port}`,
        password: 'fixture',
      }),
    )
    const ctx = {} as Plugin.Context
    const add = (directory: string, create?: unknown) =>
      callOpenCode(ctx, 'projects.add', { directory, create })
    const directory = join(root, 'parent', 'new-project')
    await assert.rejects(add(directory), { code: 'ENOENT' })
    await assert.rejects(stat(directory), { code: 'ENOENT' })
    await assert.rejects(add(directory, 'true'), /Invalid create/)
    await assert.rejects(add('relative', true), /absolute directory/)
    assert.equal(requested.length, 0)
    const expected = { id: directory, directory, name: 'new-project' }
    assert.deepEqual(await add(directory, true), expected)
    assert((await stat(directory)).isDirectory())
    const file = join(directory, 'keep.txt')
    await writeFile(file, 'existing content')
    assert.deepEqual(await add(directory), expected)
    assert.deepEqual(await add(directory, true), expected)
    assert.equal(await readFile(file, 'utf8'), 'existing content')
    await assert.rejects(add(file, true))
    assert.deepEqual(requested, [directory, directory, directory])
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
