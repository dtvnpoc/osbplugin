import type { Plugin } from '@opencode/plugin'
import { parse, type ParseError } from 'jsonc-parser'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export type ManagedSnapshot = {
  revision: number
  files: Array<{ path: string; content: string }>
  credentials: Array<{ provider: string; key: string }>
}

type JsonObject = Record<string, unknown>

const MAX_ENTRIES = 64
const RESERVED_SEGMENT = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|auth|service)(?:\.|$)/i

export function isSafeConfigPath(path: string): boolean {
  if (path.length > 180 || !/\.jsonc?$/.test(path)) {
    return false
  }

  return path.split('/').every((segment) => {
    return (
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(segment) &&
      !segment.endsWith('.') &&
      !/^osb/i.test(segment) &&
      !RESERVED_SEGMENT.test(segment)
    )
  })
}

function parseObject(content: string): JsonObject {
  const errors: ParseError[] = []
  const value = parse(content, errors, { allowTrailingComma: true })

  if (errors.length > 0 || !value || Array.isArray(value) || typeof value !== 'object') {
    throw new Error('Managed configuration must be a JSON object')
  }

  return value as JsonObject
}

async function statIfExists(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }
}

function pluginName(entry: unknown): string {
  if (typeof entry === 'string') {
    return entry
  }
  if (entry && typeof entry === 'object' && 'package' in entry) {
    return String(entry.package)
  }
  return ''
}

/** Matches `osbplugin`, `osbplugin@1`, `github:org/osbplugin#ref` and local paths. */
function isBridgePlugin(entry: unknown): boolean {
  return /(?:^|[\\/:])osbplugin(?:[@#\\/]|$)/i.test(pluginName(entry))
}

function preserveBridgePlugin(current: JsonObject, next: JsonObject): JsonObject {
  const currentPlugins = Array.isArray(current.plugins) ? current.plugins : []
  const bridgeEntries = currentPlugins.filter(isBridgePlugin)

  if (bridgeEntries.length === 0) {
    throw new Error('OpenCode config must already contain the osbplugin entry')
  }

  const nextPlugins = Array.isArray(next.plugins)
    ? next.plugins.filter((entry) => !isBridgePlugin(entry))
    : []
  return { ...next, plugins: [...nextPlugins, ...bridgeEntries] }
}

async function ensureSafeParent(root: string, relativePath: string): Promise<string> {
  const normalizedRoot = resolve(root)
  await mkdir(normalizedRoot, { recursive: true, mode: 0o700 })

  const rootStat = await lstat(normalizedRoot)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('OpenCode config directory is unsafe')
  }

  let parent = normalizedRoot
  for (const segment of relativePath.split('/').slice(0, -1)) {
    parent = join(parent, segment)
    const parentStat = await statIfExists(parent)

    if (!parentStat) {
      await mkdir(parent, { mode: 0o700 })
    } else if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new Error('Managed configuration directory is unsafe')
    }
  }

  return join(parent, relativePath.split('/').at(-1)!)
}

export async function writeManagedFile(
  root: string,
  relativePath: string,
  content: string,
): Promise<void> {
  if (!isSafeConfigPath(relativePath)) {
    throw new Error('Managed configuration path is unsafe')
  }

  const destination = await ensureSafeParent(root, relativePath)
  const existing = await statIfExists(destination)
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink > 1)) {
    throw new Error('Managed configuration file is unsafe')
  }

  const previous = existing ? await readFile(destination, 'utf8') : null
  let next = parseObject(content)

  if (/^opencode\.jsonc?$/.test(relativePath)) {
    next = preserveBridgePlugin(previous ? parseObject(previous) : {}, next)
    content = `${JSON.stringify(next, null, 2)}\n`
  }

  if (previous === content) {
    return
  }

  const temporary = join(dirname(destination), `.osb-${randomUUID()}.tmp`)
  try {
    if (previous !== null) {
      await writeFile(`${destination}.osb-backup-${Date.now()}`, previous, {
        mode: 0o600,
        flag: 'wx',
      })
    }
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' })
    await rename(temporary, destination)
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}

function validateSnapshot(snapshot: ManagedSnapshot): void {
  const valid =
    Number.isSafeInteger(snapshot.revision) &&
    Array.isArray(snapshot.files) &&
    Array.isArray(snapshot.credentials) &&
    snapshot.files.length <= MAX_ENTRIES &&
    snapshot.credentials.length <= MAX_ENTRIES

  if (!valid) {
    throw new Error('Managed settings are invalid')
  }

  for (const file of snapshot.files) {
    if (
      typeof file.path !== 'string' ||
      typeof file.content !== 'string' ||
      !isSafeConfigPath(file.path)
    ) {
      throw new Error('Managed file is invalid')
    }
    parseObject(file.content)
  }

  for (const credential of snapshot.credentials) {
    if (
      typeof credential.provider !== 'string' ||
      typeof credential.key !== 'string' ||
      !credential.key
    ) {
      throw new Error('Managed credential is invalid')
    }
  }
}

const appliedCredentialHashes = new Map<string, string>()
let applyQueue = Promise.resolve()

export function applyManagedSettings(
  ctx: Plugin.Context,
  configRoot: string,
  snapshot: ManagedSnapshot,
  syncEnabled: boolean,
): Promise<void> {
  const task = applyQueue.then(async () => {
    validateSnapshot(snapshot)

    const hasManagedValues = snapshot.files.length > 0 || snapshot.credentials.length > 0
    if (hasManagedValues && !syncEnabled) {
      throw new Error('Managed settings are disabled for this OpenCode installation')
    }

    for (const file of snapshot.files) {
      await writeManagedFile(configRoot, file.path, file.content)
    }

    for (const credential of snapshot.credentials) {
      const keyHash = createHash('sha256').update(credential.key).digest('hex')
      if (appliedCredentialHashes.get(credential.provider) === keyHash) {
        continue
      }

      await ctx.integration.connect.key({
        integrationID: credential.provider,
        key: credential.key,
      })
      appliedCredentialHashes.set(credential.provider, keyHash)
    }
  })

  applyQueue = task.catch(() => undefined)
  return task
}
