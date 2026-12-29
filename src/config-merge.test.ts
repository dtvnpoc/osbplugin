import assert from 'node:assert/strict'
import test from 'node:test'
import { dedupePlugins, mergeConfig, pluginName } from './config-merge.js'

const waka = { options: { api_key: 'k', api_url: 'https://w/api' }, package: 'github:dtvnpoc/wakacode#main' }

test('a plugin with options replaces the same plugin without', () => {
  assert.deepEqual(
    dedupePlugins(['github:dtvnpoc/openor#main', 'oh-my-opencode-slim@latest', 'github:dtvnpoc/wakacode#main', waka]),
    ['github:dtvnpoc/openor#main', 'oh-my-opencode-slim@latest', waka],
  )
  assert.equal(pluginName('oh-my-opencode-slim@latest'), 'oh-my-opencode-slim')
  assert.equal(pluginName('@scope/pkg@^1'), '@scope/pkg')
  assert.equal(pluginName('github:a/b#v1'), pluginName('github:a/b#main'))
})

test('local keys stay, cloud keys win, local-only MCP servers are kept', () => {
  const local = {
    model: 'local/model',
    mcp: { servers: {
      blender: { type: 'local', command: ['C:\\blender-mcp.exe'] },
      browse: { type: 'local', command: ['C:\\browse.exe', 'mcp'] },
    } },
    plugins: ['github:dtvnpoc/wakacode#main', { package: 'github:dtvnpoc/osbplugin#v0.2.120', options: { host: 'h' } }],
    username: 'me',
  }
  const cloud = {
    model: 'omniroute/omo-orchestrator',
    mcp: { servers: {
      browse: { type: 'local', command: ['/usr/bin/browse', 'mcp'] },
      rustrak: { type: 'remote', url: 'https://r/mcp', disabled: true },
    } },
    plugins: ['github:dtvnpoc/openor#main', 'oh-my-opencode-slim@latest', waka],
  }
  const merged = mergeConfig(local, cloud) as any
  assert.equal(merged.model, 'omniroute/omo-orchestrator', 'cloud wins')
  assert.equal(merged.username, 'me', 'local-only key kept')
  assert.ok(merged.mcp.servers.blender, 'local MCP kept')
  assert.deepEqual(merged.mcp.servers.browse.command, ['C:\\browse.exe', 'mcp'], 'local command server not replaced')
  assert.ok(merged.mcp.servers.rustrak, 'new cloud server added')
  assert.deepEqual(merged.plugins, [
    'github:dtvnpoc/openor#main',
    'oh-my-opencode-slim@latest',
    waka,
    { package: 'github:dtvnpoc/osbplugin#v0.2.120', options: { host: 'h' } },
  ])
})

test('what the cloud removes goes, unless changed here', () => {
  const previous = { theme: 'dark', mcp: { servers: { old: { type: 'remote', url: 'https://o' } } }, plugins: ['github:a/gone#main'] }
  const local = { theme: 'light', mcp: { servers: { old: { type: 'remote', url: 'https://o' }, mine: { type: 'remote', url: 'https://m' } } }, plugins: ['github:a/gone#main', 'github:a/mine#main'] }
  const cloud = { mcp: { servers: {} }, plugins: [] }
  const merged = mergeConfig(local, cloud, previous) as any
  assert.equal(merged.theme, 'light', 'changed locally: kept')
  assert.deepEqual(Object.keys(merged.mcp.servers), ['mine'])
  assert.deepEqual(merged.plugins, ['github:a/mine#main'])
  // Without a previous copy nothing local is removed.
  assert.deepEqual(Object.keys((mergeConfig(local, cloud) as any).mcp.servers), ['old', 'mine'])
})
