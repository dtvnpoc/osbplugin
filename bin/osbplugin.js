#!/usr/bin/env node
import { parse, modify, applyEdits } from 'jsonc-parser'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

// OpenCode installs plugins from npm specs or git specs like this one.
const DEFAULT_PACKAGE = 'github:dtvnpoc/osbplugin#main'
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function usage() {
  console.log(`Usage:
  npx github:dtvnpoc/osbplugin install --host https://example.com [--sync] [--project]

Options:
  --host      Public origin of OSB Manager. Cloudflare Tunnel HTTPS origins are supported.
  --sync      Allow the manager to replace managed OpenCode JSON files and provider keys.
  --project   Write .opencode/opencode.jsonc in the current directory instead of global config.
  --package   Plugin spec written to the config (default: ${DEFAULT_PACKAGE}).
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
  return existsSync(jsonc) || !existsSync(json) ? jsonc : json
}

function projectConfigFile() {
  return join(process.cwd(), '.opencode', 'opencode.jsonc')
}

/** Matches `osbplugin`, `osbplugin@1`, `github:org/osbplugin#ref` and local paths. */
function isOsbPlugin(entry) {
  const name = typeof entry === 'string' ? entry : entry?.package
  return typeof name === 'string' && /(?:^|[\\/:])osbplugin(?:[@#\\/]|$)/i.test(name)
}

async function install(args) {
  const host = normalizeHost(option(args, '--host'))
  const pluginPackage = option(args, '--package') ?? DEFAULT_PACKAGE
  const file = args.includes('--project') ? projectConfigFile() : globalConfigFile()
  const original = existsSync(file)
    ? await readFile(file, 'utf8')
    : '{\n  "$schema": "https://opencode.ai/config.json"\n}\n'
  const config = parse(original, [], { allowTrailingComma: true })

  if (!config || typeof config !== 'object' || Array.isArray(config)) {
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
  if (existsSync(file)) {
    await writeFile(`${file}.osbplugin-backup-${Date.now()}`, original, { flag: 'wx' })
  }
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, updated, { flag: 'wx' })
  await rename(temporary, file)

  console.log(`Configured ${pluginPackage} in ${file}`)
  console.log(
    'OpenCode reloads config automatically. If it is already open, use /reload if needed.',
  )
  console.log('When prompted, choose Authorize and approve the displayed code in OSB Manager.')
}

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  usage()
} else if (args[0] !== 'install') {
  usage()
  process.exitCode = 1
} else {
  install(args.slice(1)).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Installation failed')
    process.exitCode = 1
  })
}
