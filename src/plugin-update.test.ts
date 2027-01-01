import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareVersions, isOsbPlugin, isPinnedOsbPlugin, outdatedTargets, retag, retagConfig, selfUpdate } from './plugin-update.js'

test('only newer pinned osbplugin releases are retagged', () => {
  assert.equal(retag('github:dtvnpoc/osbplugin#v0.2.120', 'v0.2.123'), 'github:dtvnpoc/osbplugin#v0.2.123')
  assert.equal(retag('github:dtvnpoc/osbplugin#v0.2.123', 'v0.2.123'), null, 'same')
  assert.equal(retag('github:dtvnpoc/osbplugin#v0.2.123', 'v0.2.9'), null, 'older')
  assert.equal(retag('github:dtvnpoc/osbplugin#main', 'v0.2.123'), null, 'branch: OpenCode updates it')
  assert.equal(retag('/root/workspace/osbplugin', 'v0.2.123'), null, 'local checkout')
  assert.equal(retag('github:dtvnpoc/osbplugin#v0.2.120', 'main'), null, 'tags only')
  assert.ok(compareVersions('v0.2.10', 'v0.2.9') > 0)
})

test('config edits keep comments and other plugins', () => {
  const text = `{
  // my plugins
  "plugins": [
    { "package": "github:dtvnpoc/wakacode#main", "options": { "api_key": "k" } },
    { "package": "github:dtvnpoc/osbplugin#v0.2.120", "options": { "host": "https://m" } },
  ],
}`
  const edit = retagConfig(text, 'v0.2.123')!
  assert.equal(edit.from, 'github:dtvnpoc/osbplugin#v0.2.120')
  assert.ok(edit.text.includes('// my plugins'))
  assert.ok(edit.text.includes('"github:dtvnpoc/osbplugin#v0.2.123"'))
  assert.ok(edit.text.includes('wakacode#main'))
  assert.ok(edit.text.includes('"host": "https://m"'))
  assert.equal(retagConfig(edit.text, 'v0.2.123'), null, 'nothing left to do')
  assert.ok(retagConfig('{"plugins":["github:dtvnpoc/osbplugin#v0.2.1"]}', 'v0.2.2')!.text.includes('#v0.2.2'))
})

test('self update rewrites the config file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'osb-upd-'))
  const file = join(dir, 'opencode.json')
  await writeFile(file, JSON.stringify({ plugins: [['github:dtvnpoc/osbplugin#v0.2.120', { host: 'x' }]] }))
  const changed = await selfUpdate('v0.2.123', [file])
  assert.deepEqual(changed.map((c) => c.to), ['github:dtvnpoc/osbplugin#v0.2.123'])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).plugins[0], ['github:dtvnpoc/osbplugin#v0.2.123', { host: 'x' }])
})

test('outdated list skips this plugin and non-packages', () => {
  const list = [
    { source: { type: 'package', target: 'github:dtvnpoc/wakacode#main', outdated: true as const }, state: { status: 'active' } },
    { source: { type: 'package', target: 'github:dtvnpoc/osbplugin#main', outdated: true as const }, state: { status: 'active' } },
    { source: { type: 'package', target: 'npm-thing@^1', version: '1.0.0' }, state: { status: 'active' } },
    { source: { type: 'local', path: '/x' }, state: { status: 'active' } },
  ]
  assert.deepEqual(outdatedTargets(list, isOsbPlugin), ['github:dtvnpoc/wakacode#main'])
  // On a branch this plugin updates through OpenCode like the others; pinned it does not.
  assert.deepEqual(outdatedTargets(list, isPinnedOsbPlugin), ['github:dtvnpoc/wakacode#main', 'github:dtvnpoc/osbplugin#main'])
  assert.equal(isPinnedOsbPlugin('github:dtvnpoc/osbplugin#v0.2.127'), true)
})
