import assert from 'node:assert/strict'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { locateGuiManifest, parseManifest, readGuiBundle } from './plugin-gui.js'
import { parse } from './toml.js'

const MANIFEST = [
  '# WakaCode GUI',
  'id = "wakacode"',
  'name = "WakaCode GUI"',
  'version = "0.1.0"',
  'contract = "1.22"',
  'entry = "init.tsx"',
  'capabilities = ["server-rpc"]',
  '',
  '[[settings_search]]',
  'id = "ignored"',
].join('\n')

async function pluginFolder(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'osb-gui-'))
  await mkdir(join(root, 'gui'))
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'wakacode', exports: { './gui-experimental': './gui/plugin.toml' } }),
  )
  await writeFile(join(root, 'gui', 'plugin.toml'), MANIFEST)
  await writeFile(join(root, 'gui', 'init.tsx'), 'export default 1\n')
  await writeFile(join(root, 'gui', 'status-view.ts'), 'export const x = 1\n')
  return root
}

test('parses plugin.toml top-level keys and skips tables', () => {
  const value = parse(MANIFEST)
  assert.equal(value.id, 'wakacode')
  assert.deepEqual(value.capabilities, ['server-rpc'])
  assert.equal(value.contract, '1.22')

  const manifest = parseManifest(MANIFEST)
  assert.equal(manifest.entry, 'init.tsx')
  assert.deepEqual(manifest.capabilities, ['server-rpc'])
})

test('rejects manifests with unsafe ids or entries', () => {
  assert.throws(() => parseManifest(MANIFEST.replace('"wakacode"', '"../x"')))
  assert.throws(() => parseManifest(MANIFEST.replace('"init.tsx"', '"../../etc/passwd"')))
})

test('reads the GUI folder declared by ./gui-experimental', async () => {
  const root = await pluginFolder()
  const manifest = await locateGuiManifest({ type: 'local', path: root })
  assert.ok(manifest?.endsWith('plugin.toml'))

  const bundle = await readGuiBundle('wakacode', manifest!)
  assert.equal(bundle.manifest.id, 'wakacode')
  assert.deepEqual(
    bundle.files.map((file) => file.path),
    ['init.tsx', 'plugin.toml', 'status-view.ts'],
  )
  assert.match(bundle.revision, /^[0-9a-f]{64}$/)
})

test('skips symlinks inside the GUI folder', async (t) => {
  const root = await pluginFolder()
  const outside = join(root, 'secret.ts')
  await writeFile(outside, 'export const secret = 1\n')
  try {
    await symlink(outside, join(root, 'gui', 'linked.ts'))
  } catch {
    t.skip('symlinks are not available here')
    return
  }

  const bundle = await readGuiBundle('wakacode', join(root, 'gui', 'plugin.toml'))
  assert.ok(!bundle.files.some((file) => file.path === 'linked.ts'))
})

test('fails when the declared entry file is missing', async () => {
  const root = await pluginFolder()
  await writeFile(join(root, 'gui', 'plugin.toml'), MANIFEST.replace('init.tsx', 'missing.tsx'))
  await assert.rejects(readGuiBundle('wakacode', join(root, 'gui', 'plugin.toml')), /missing/)
})
