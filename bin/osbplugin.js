#!/usr/bin/env node
import { parse, modify, applyEdits } from 'jsonc-parser'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, writeFile, lstat, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import manifest from '../package.json' with { type: 'json' }

// OpenCode installs plugins from npm specs or git specs like this one.
// Follows the main branch, not a release tag: OpenCode's plugin check reports a
// branch spec as outdated and its plugin update moves it (the manager's Plugin
// updates do this on a schedule), so computers never stay on an old version.
const DEFAULT_PACKAGE = 'github:dtvnpoc/osbplugin#main'
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function usage() {
  console.log(`Usage:
  npx setup-osb [install] --host https://example.com [--sync] [--project]

Options:
  --host      Public origin of OSB Manager. Cloudflare Tunnel HTTPS origins are supported.
  --sync      Allow the manager to sync managed OpenCode configuration files.
  --no-sync-auth  Do not share provider and MCP logins (enabled with global --sync).
  --sync-auth     Explicitly enable login sync (same as global --sync).
              Restart OpenCode after changing consent; project installs never change consent.
  --project   Write the project .opencode config instead of global config.
  --package   Plugin spec written to the config (default: ${DEFAULT_PACKAGE}).
  --code      One-time 6-digit setup code from the manager's Connect page: this computer is
              connected without an approval step.
`)
}

function option(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

function normalizeHost(value) {
  if (!value) {
    throw new Error('Missing --host')
  }

  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Host must be an origin such as https://example.com')
  }

  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) {
    throw new Error('Use HTTPS for a remote manager')
  }

  return url.origin
}

function globalConfigFile() {
  const root = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'opencode')
  const jsonc = join(root, 'opencode.jsonc')
  const json = join(root, 'opencode.json')
  return existsSync(jsonc) ? jsonc : json
}

// OpenCode merges opencode.json and opencode.jsonc, so a stale entry in the
// other file would load a second, older copy of the plugin.
async function removeFromSibling(file) {
  const other = file.endsWith('.jsonc') ? file.slice(0, -1) : `${file}c`
  if (!existsSync(other)) return
  const text = await readFile(other, 'utf8')
  const errors = []
  const config = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || !Array.isArray(config?.plugins) || !config.plugins.some(isOsbPlugin)) return
  const updated = applyEdits(
    text,
    modify(text, ['plugins'], config.plugins.filter((entry) => !isOsbPlugin(entry)), {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
    }),
  )
  const temporary = `${other}.${process.pid}.tmp`
  await writeFile(temporary, updated, { flag: 'wx' })
  await rename(temporary, other)
  console.log(`Removed the old osbplugin entry from ${other}`)
}

function projectConfigFile() {
  const root = join(process.cwd(), '.opencode')
  const jsonc = join(root, 'opencode.jsonc')
  return existsSync(jsonc) ? jsonc : join(root, 'opencode.json')
}

/** Matches `osbplugin`, `osbplugin@1`, `github:org/osbplugin#ref` and local paths. */
function isOsbPlugin(entry) {
  const name = typeof entry === 'string' ? entry : entry?.package
  return typeof name === 'string' && /(?:^|[\\/:])osbplugin(?:[@#\\/]|$)/i.test(name)
}

async function install(args) {
  const host = normalizeHost(option(args, '--host'))
  if (
    args.includes('--sync-auth') &&
    (!args.includes('--sync') || args.includes('--project') || args.includes('--no-sync-auth'))
  ) {
    throw new Error('--sync-auth requires --sync and a global installation')
  }
  const setupCode = option(args, '--code')
  if (setupCode !== undefined && !/^\d{6}$/.test(setupCode)) {
    throw new Error('--code must be the 6-digit setup code from the Connect page')
  }
  const pluginPackage = option(args, '--package') ?? DEFAULT_PACKAGE
  const file = args.includes('--project') ? projectConfigFile() : globalConfigFile()
  const original = existsSync(file)
    ? await readFile(file, 'utf8')
    : '{\n  "$schema": "https://opencode.ai/config.json"\n}\n'
  const errors = []
  const config = parse(original, errors, { allowTrailingComma: true })

  if (errors.length || !config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`${file} is not a JSON object`)
  }

  const plugins = Array.isArray(config.plugins)
    ? config.plugins.filter((entry) => !isOsbPlugin(entry))
    : []
  plugins.push({
    package: pluginPackage,
    options: {
      host,
      sync: args.includes('--sync'),
    },
  })

  const edits = modify(original, ['plugins'], plugins, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
  })
  const updated = applyEdits(original, edits)

  await mkdir(dirname(file), { recursive: true })
  if (existsSync(file) && updated !== original) {
    // One backup per config file, kept outside the config folder.
    const backups = join(process.env.OSB_ENROLLMENT_DIR ?? join(homedir(), '.osbplugin'), 'backups')
    await mkdir(backups, { recursive: true, mode: 0o700 })
    const full = resolve(file)
    const name = `${createHash('sha256').update(full).digest('hex').slice(0, 16)}-${basename(full)}`
    await writeFile(join(backups, name), original, { mode: 0o600 })
  }
  for (const name of await readdir(dirname(file))) {
    const rest = name.startsWith(basename(file)) ? name.slice(basename(file).length) : ''
    if (/^\.(osb-backup-\d+-[a-f0-9-]+|osbplugin-backup-\d+)$/.test(rest))
      await unlink(join(dirname(file), name)).catch(() => {})
  }
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, updated, { flag: 'wx' })
  await rename(temporary, file)
  await removeFromSibling(file)

  if (!args.includes('--project')) {
    const dir = process.env.OSB_ENROLLMENT_DIR ?? join(homedir(), '.osbplugin')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const info = await lstat(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe enrollment directory')
    const marker = join(dir, `sync-auth-${createHash('sha256').update(host).digest('hex')}.json`)
    if (args.includes('--sync') && !args.includes('--no-sync-auth')) {
      const tmp = `${marker}.${randomUUID()}.tmp`
      await writeFile(tmp, JSON.stringify({ origin: host }), { mode: 0o600, flag: 'wx' })
      await rename(tmp, marker)
    } else {
      await unlink(marker).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
    }
    console.log('Restart OpenCode to apply the login sync consent change.')
  }
  if (setupCode) {
    // The plugin takes it once, on its next start or lock check, and enrolls
    // without an approval step. Only this user can read it.
    const dir = process.env.OSB_ENROLLMENT_DIR ?? join(homedir(), '.osbplugin')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const info = await lstat(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe enrollment directory')
    const target = join(dir, `setup-${createHash('sha256').update(host).digest('hex')}.json`)
    const tmp = `${target}.${randomUUID()}.tmp`
    await writeFile(tmp, JSON.stringify({ origin: host, code: setupCode }), { mode: 0o600, flag: 'wx' })
    await rename(tmp, target)
  }
  console.log(`Configured ${pluginPackage} in ${file}`)
  console.log(
    'OpenCode reloads config automatically. If it is already open, use /reload if needed.',
  )
  console.log(
    setupCode
      ? 'This computer connects to OSB Manager on its own once OpenCode loads the plugin (within about 15 seconds).'
      : 'Then run "Connect to OSB Manager" in OpenCode (/osb-auth in TUI) and allow the computer on the page it opens.',
  )
}

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  usage()
} else if (args[0] && args[0] !== 'install' && !args[0].startsWith('--')) {
  usage()
  process.exitCode = 1
} else {
  install(args[0] === 'install' ? args.slice(1) : args).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Installation failed')
    process.exitCode = 1
  })
}
