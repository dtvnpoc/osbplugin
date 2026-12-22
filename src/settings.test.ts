import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { isSafeConfigPath, writeManagedFile } from './settings.js'

test('accepts only managed JSON paths inside the config root', () => {
  assert.equal(isSafeConfigPath('opencode.json'), true)
  assert.equal(isSafeConfigPath('plugins/oh-my-opencode-slim.json'), true)
  assert.equal(isSafeConfigPath('../auth.json'), false)
  assert.equal(isSafeConfigPath('auth.json'), false)
  assert.equal(isSafeConfigPath('osb-token.json'), false)
  assert.equal(isSafeConfigPath('folder\\file.json'), false)
})

test('preserves the bridge plugin and backs up opencode config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osbplugin-'))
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
