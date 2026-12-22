import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse as parseToml } from './toml.js'

// Reads an OpenCode GUI plugin bundle (the `./gui-experimental` folder that
// OpenCode itself reports) so the manager can host its UI in a browser
// worker. Only that folder is read: no symlinks, bounded size and count.

const MAX_FILES = 200
const MAX_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_DEPTH = 6
const SOURCE_FILE = /\.(?:tsx?|jsx?|mjs|cjs|json|toml|css|svg|md|txt)$/i
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git'])

export type GuiManifest = {
  id: string
  name: string
  version: string
  contract: string
  entry: string
  app?: string
  description?: string
  capabilities: string[]
}

export type GuiFile = {
  path: string
  content: string
}

export type GuiBundle = {
  id: string
  revision: string
  directory: string
  manifest: GuiManifest
  files: GuiFile[]
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined
}

export function parseManifest(source: string): GuiManifest {
  const raw = parseToml(source)
  const id = text(raw.id)
  const name = text(raw.name)
  const version = text(raw.version)
  const contract = text(raw.contract)
  if (!id || !/^[a-z][a-z0-9-]{0,63}$/.test(id) || !name || !version || !contract) {
    throw new Error('Invalid plugin.toml')
  }

  const entry = text(raw.entry) ?? 'init.js'
  const app = text(raw.app)
  for (const module of [entry, app]) {
    if (module && !/^[A-Za-z0-9_./-]+\.(?:js|jsx|ts|tsx)$/.test(module)) {
      throw new Error('Invalid plugin entry')
    }
  }

  const capabilities = Array.isArray(raw.capabilities)
    ? raw.capabilities.filter((item): item is string => typeof item === 'string').slice(0, 32)
    : []

  return {
    id,
    name,
    version,
    contract,
    entry,
    ...(app ? { app } : {}),
    ...(text(raw.description) ? { description: text(raw.description) } : {}),
    capabilities,
  }
}

async function collectFiles(root: string): Promise<GuiFile[]> {
  const files: GuiFile[] = []
  let total = 0

  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) {
      return
    }
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      const path = join(directory, entry.name)
      const info = await lstat(path)
      if (info.isSymbolicLink()) {
        continue
      }
      if (info.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.')) {
          await walk(path, depth + 1)
        }
        continue
      }
      if (!info.isFile() || !SOURCE_FILE.test(entry.name)) {
        continue
      }

      total += info.size
      if (files.length >= MAX_FILES || total > MAX_TOTAL_BYTES) {
        throw new Error('GUI bundle is too large')
      }
      files.push({
        path: relative(root, path).split(sep).join('/'),
        content: await readFile(path, 'utf8'),
      })
    }
  }

  await walk(root, 0)
  return files
}

function revisionOf(files: GuiFile[]): string {
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file.path).update('\0').update(file.content).update('\0')
  }
  return hash.digest('hex')
}

/**
 * Builds the bundle for one plugin from the folder that holds its
 * `plugin.toml`. Every file read stays below that folder's real path.
 */
export async function readGuiBundle(id: string, manifestFile: string): Promise<GuiBundle> {
  const manifestPath = await realpath(manifestFile)
  const root = dirname(manifestPath)

  const manifest = parseManifest(await readFile(manifestPath, 'utf8'))
  const files = await collectFiles(root)
  const paths = new Set(files.map((file) => file.path))
  for (const module of [manifest.entry, manifest.app]) {
    if (module && !paths.has(module.replace(/^\.\//, ''))) {
      throw new Error(`GUI entry ${module} is missing`)
    }
  }

  return {
    id,
    revision: revisionOf(files),
    directory: root,
    manifest,
    files,
  }
}

// ---------------------------------------------------------------------------
// Locating a plugin's GUI folder
// ---------------------------------------------------------------------------

export type PluginSource =
  | { type: 'builtin' }
  | { type: 'sdk' }
  | { type: 'local'; path: string }
  | { type: 'package'; target: string; version?: string }

type PackageJson = {
  name?: unknown
  exports?: unknown
  dependencies?: Record<string, unknown>
}

async function readPackageJson(file: string): Promise<PackageJson | null> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as unknown
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as PackageJson)
      : null
  } catch {
    return null
  }
}

/** Resolves `exports["./gui-experimental"]` to a plain relative path. */
function guiExport(exports: unknown): string | undefined {
  if (!exports || typeof exports !== 'object' || Array.isArray(exports)) {
    return undefined
  }
  let target = (exports as Record<string, unknown>)['./gui-experimental']
  if (target && typeof target === 'object' && !Array.isArray(target)) {
    const conditions = target as Record<string, unknown>
    target = conditions.default ?? conditions.import ?? conditions.require
  }
  return typeof target === 'string' && target.startsWith('./') ? target : undefined
}

/** Finds `plugin.toml` for a package folder, staying inside that folder. */
async function manifestIn(packageDirectory: string): Promise<string | undefined> {
  const root = await realpath(packageDirectory)
  const manifest = await readPackageJson(join(root, 'package.json'))
  const declared = guiExport(manifest?.exports)
  const candidate = declared ? resolve(root, declared) : join(root, 'plugin.toml')

  if (!existsSync(candidate) || !candidate.endsWith('plugin.toml')) {
    return undefined
  }
  const real = await realpath(candidate)
  const inside = relative(root, real)
  if (inside.startsWith('..') || isAbsolute(inside)) {
    throw new Error('GUI manifest escapes the plugin package')
  }
  return real
}

function npmCacheRoot(): string {
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  return join(cache, 'opencode', 'npm')
}

/** The newest install generation in an OpenCode npm cache entry. */
async function currentGeneration(entry: string): Promise<string | undefined> {
  const names = await readdir(entry).catch(() => [] as string[])
  const generations = names
    .filter((name) => /^\d+$/.test(name) && !names.includes(`${name}.rejected`))
    .sort((a, b) => Number(a) - Number(b))
  const latest = generations.at(-1)
  return latest ? join(entry, latest) : undefined
}

function matchesTarget(target: string, name: string, spec: string): boolean {
  return target === spec || target === name || target === `${name}@${spec}`
}

/**
 * Locates an installed package plugin the way OpenCode installs it:
 * `<cache>/opencode/npm/<entry>/<generation>/node_modules/<name>`, where the
 * generation's package.json depends on the configured target.
 */
async function installedPackage(target: string): Promise<string | undefined> {
  const root = npmCacheRoot()
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue
    }
    const generation = await currentGeneration(join(root, entry.name))
    if (!generation) {
      continue
    }
    const manifest = await readPackageJson(join(generation, 'package.json'))
    for (const [name, spec] of Object.entries(manifest?.dependencies ?? {})) {
      if (typeof spec === 'string' && matchesTarget(target, name, spec)) {
        const directory = join(generation, 'node_modules', ...name.split('/'))
        if (existsSync(join(directory, 'package.json'))) {
          return directory
        }
      }
    }
  }
  return undefined
}

/** Returns the absolute path of a plugin's `plugin.toml`, if it has one. */
export async function locateGuiManifest(source: PluginSource): Promise<string | undefined> {
  if (source.type === 'local') {
    return manifestIn(source.path)
  }
  if (source.type === 'package') {
    const directory = await installedPackage(source.target)
    return directory ? manifestIn(directory) : undefined
  }
  return undefined
}
