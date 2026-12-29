import type { Plugin } from '@opencode/plugin'
import { parse, modify, applyEdits, type ParseError } from 'jsonc-parser'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseRuntimeMcp } from './access.js'
import { mergeConfig, rewriteConfig } from './config-merge.js'
import { enrollmentDirectory, normalizeHost, type Enrollment } from './enrollment.js'
import { applyCredentials, type CredentialRecord, type Credential } from './sync-auth.js'

const MiB = 1024 * 1024
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const validDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export type FileEntry = {
  path: string
  sha256: string
  size: number
  binary?: boolean
  skill?: string
}
export type ManagedSnapshot = {
  revision: number
  patterns: string[]
  files: FileEntry[]
  credentials?: Credential[]
  force?: { path: string; sha256: string }[]
  /** MCP state for this computer by server name; see access.ts. */
  mcp?: unknown
}
type FileRecord = {
  manifest: string
  local: string
  skill?: string
  runtimeMcp?: true
  /** Main configs: the cloud copy last merged in (JSON), for removals. */
  cloud?: string
}
type RuntimeServers = { servers: Record<string, unknown>; timeout?: Record<string, unknown> }
export type ApplyOptions = {
  /** Receives synced MCP servers kept out of the config file. Returns whether they changed. */
  mcp?: (value: RuntimeServers) => Promise<boolean>
  /** How files are shown by `sync.read`; conflict digests must match what the manager reads. */
  view?: (path: string, data: Buffer) => Buffer
  /** Reloads domains in every loaded location; defaults to the given context only. */
  reload?: (pick: (ctx: Plugin.Context) => Reloadable[]) => Promise<void>
}
type Reloadable = { reload(): Promise<void> }
type RecordState = {
  files: Record<string, FileRecord>
  credentials: Record<string, CredentialRecord>
}
type SyncResult = { error: string | null; conflicts: FileEntry[] }

function safePath(path: string, pattern = false): boolean {
  if (
    typeof path !== 'string' ||
    Buffer.byteLength(path) > (pattern ? 256 : 512) ||
    /[\p{Cc}<>:"\\|]/u.test(path) ||
    (!pattern && /[?*]/.test(path))
  )
    return false
  const parts = path.split('/')
  return (
    parts.length <= 16 &&
    parts.every((part) => {
      const lower = part.toLowerCase()
      return (
        !!part &&
        Buffer.byteLength(part) <= 128 &&
        !part.startsWith(' ') &&
        !/[. ]$/.test(part) &&
        (!pattern || part === '**' || !part.includes('**')) &&
        !['.git', 'node_modules', 'auth.json', 'auth.jsonc', 'service.json', '.env'].includes(
          lower,
        ) &&
        !/^\.?osb/i.test(part) &&
        !lower.includes('.osb-backup-') &&
        !lower.includes('.osbplugin-backup-') &&
        !/^(con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])$/i.test(
          part.split('.')[0].trimEnd(),
        )
      )
    })
  )
}
export const isSafeConfigPath = (path: string) => safePath(path)
function matchSegment(pattern: string, value: string): boolean {
  const chars = Array.from(value),
    pat = Array.from(pattern)
  let dp = new Array<boolean>(chars.length + 1).fill(false)
  dp[0] = true
  for (const ch of pat) {
    const next = new Array<boolean>(chars.length + 1).fill(false)
    for (let i = 0; i <= chars.length; i++)
      next[i] =
        ch === '*'
          ? dp[i] || (i > 0 && next[i - 1])
          : i > 0 && dp[i - 1] && (ch === '?' || ch === chars[i - 1])
    dp = next
  }
  return dp[chars.length]
}
export function matches(path: string, patterns: string[]): boolean {
  const parts = path.split('/')
  return patterns.some((pattern) => {
    let dp = new Array<boolean>(parts.length + 1).fill(false)
    dp[0] = true
    for (const segment of pattern.split('/')) {
      const next = new Array<boolean>(parts.length + 1).fill(false)
      for (let i = 0; i <= parts.length; i++)
        next[i] =
          segment === '**'
            ? dp[i] || (i > 0 && next[i - 1])
            : i > 0 && dp[i - 1] && matchSegment(segment, parts[i - 1])
      dp = next
    }
    return dp[parts.length]
  })
}
function validatePatterns(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 80 || !value.every((p) => safePath(p, true)))
    throw new Error('invalid_patterns')
  return value
}
async function stat(path: string) {
  try {
    return await lstat(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}
// Check every ancestor, including those above the configured root, before opening.
async function safeDirectory(path: string, create = false): Promise<boolean> {
  const full = resolve(path),
    parent = dirname(full)
  if (parent !== full && !(await safeDirectory(parent, create))) return false
  let info = await stat(full)
  if (!info && create) {
    await mkdir(full, { mode: 0o700 }).catch((e) => {
      if (e.code !== 'EEXIST') throw e
    })
    info = await stat(full)
  }
  if (!info) return false
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('unsafe directory')
  return true
}
async function safeRead(path: string, max = MiB): Promise<Buffer | null> {
  if (!(await safeDirectory(dirname(path)))) return null
  const info = await stat(path)
  if (!info) return null
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('unsafe file')
  if (info.size > max) throw new Error('too_large')
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const current = await handle.stat()
    if (
      !current.isFile() ||
      current.nlink !== 1 ||
      current.ino !== info.ino ||
      current.dev !== info.dev
    )
      throw new Error('unsafe file')
    const buffer = Buffer.alloc(max + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size > max) throw new Error('too_large')
    return buffer.subarray(0, size)
  } finally {
    await handle.close()
  }
}
export function fileEntry(path: string, data: Buffer): FileEntry {
  let binary = data.subarray(0, 8192).includes(0)
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    binary = true
  }
  return { path, sha256: digest(data), size: data.length, binary }
}
type View = (path: string, data: Buffer) => Buffer
export async function scan(root: string, input: unknown, view: View = (_, data) => data) {
  const patterns = validatePatterns(input),
    files: FileEntry[] = [],
    skipped: { path: string; reason: string }[] = []
  let visited = 0,
    bytes = 0
  async function walk(dir: string, prefix: string) {
    if (!(await safeDirectory(dir))) return
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (++visited > 20000) return
      const path = prefix + entry.name
      if (!safePath(path) || entry.isSymbolicLink()) continue
      if (entry.isDirectory() && path.split('/').length < 16) {
        await walk(join(dir, entry.name), path + '/')
        continue
      }
      if (!entry.isFile() || !matches(path, patterns)) continue
      try {
        const raw = await safeRead(join(root, path))
        if (!raw) continue
        const data = view(path, raw)
        if (files.length >= 1000 || bytes + data.length > 20 * MiB) {
          if (skipped.length < 200) skipped.push({ path, reason: 'limit' })
          continue
        }
        files.push(fileEntry(path, data))
        bytes += data.length
      } catch (e) {
        if ((e as Error).message === 'too_large' && skipped.length < 200)
          skipped.push({ path, reason: 'too_large' })
      }
    }
  }
  await walk(resolve(root), '')
  return { files, skipped }
}
export async function readPaths(root: string, paths: unknown, view: View = (_, data) => data) {
  if (!Array.isArray(paths) || paths.length > 1000 || !paths.every(isSafeConfigPath))
    throw new Error('invalid_paths')
  const files = []
  let bytes = 0
  for (const path of new Set<string>(paths)) {
    let data: Buffer | null
    try {
      data = await safeRead(join(root, path))
    } catch {
      continue
    }
    if (!data) continue
    data = view(path, data)
    bytes += data.length
    if (bytes > MiB) throw new Error('read_limit')
    files.push({ ...fileEntry(path, data), base64: data.toString('base64') })
  }
  return { files }
}
function config(path: string) {
  return /^opencode\.jsonc?$/i.test(path)
}
function parseObject(data: Buffer) {
  const errors: ParseError[] = []
  const value = parse(data.toString('utf8'), errors, { allowTrailingComma: true })
  if (errors.length || !value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('invalid config')
  return value as Record<string, unknown>
}
function bridge(entry: unknown) {
  const name =
    typeof entry === 'string'
      ? entry
      : Array.isArray(entry)
        ? entry[0]
        : entry && typeof entry === 'object' && 'package' in entry
          ? entry.package
          : ''
  return typeof name === 'string' && /(?:^|[\\/:])osbplugin(?:[@#\\/]|$)/i.test(name)
}
function semanticObject(data: Buffer) {
  const obj = parseObject(data)
  if (Array.isArray(obj.plugins)) {
    obj.plugins = obj.plugins.filter((p) => !bridge(p))
    if (!(obj.plugins as unknown[]).length) delete obj.plugins
  }
  return obj
}
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, ordered(item)]),
    )
  return value
}
function semantic(path: string, data: Buffer) {
  if (config(path)) {
    try {
      return digest(JSON.stringify(ordered(semanticObject(data))))
    } catch {}
  }
  return digest(data)
}
function previousSemantic(path: string, data: Buffer) {
  try {
    return config(path) ? digest(JSON.stringify(semanticObject(data))) : digest(data)
  } catch {
    return digest(data)
  }
}
function emptyConfig(path: string, data: Buffer) {
  if (!config(path)) return false
  try {
    return Object.keys(semanticObject(data)).every((k) => k === '$schema')
  } catch {
    return false
  }
}
function withoutRuntimeServers(merged: Record<string, unknown>, cloud: Record<string, unknown>) {
  const mcp = merged.mcp
  const synced = isObject(cloud.mcp) && isObject(cloud.mcp.servers) ? cloud.mcp.servers : {}
  if (!isObject(mcp) || !isObject(mcp.servers)) return
  for (const [name, server] of Object.entries(mcp.servers))
    if (name in synced && JSON.stringify(server) === JSON.stringify(synced[name])) delete mcp.servers[name]
  if (!Object.keys(mcp.servers).length) delete mcp.servers
  if (!Object.keys(mcp).length) delete merged.mcp
}
/** The cloud config as merged (bridge entries dropped), stored to detect removals next time. */
function cloudCopy(path: string, incoming: Buffer): string | undefined {
  if (!config(path)) return undefined
  try {
    const value = parseObject(incoming)
    if (Array.isArray(value.plugins)) value.plugins = value.plugins.filter((p) => !bridge(p))
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}
/**
 * The file to write: for a main config, the local file with the cloud's keys
 * merged on top (config-merge.ts); other files are replaced.
 */
function target(
  path: string,
  incoming: Buffer,
  old: Buffer | null,
  previous?: string,
  merge = true,
  runtimeMcp = false,
) {
  if (!config(path)) return incoming
  if (old && merge) {
    try {
      const local = parseObject(old)
      const cloud = JSON.parse(cloudCopy(path, incoming) ?? '') as Record<string, unknown>
      const before = previous ? (JSON.parse(previous) as Record<string, unknown>) : undefined
      const merged = mergeConfig(local as never, cloud as never, before as never) as Record<string, unknown>
      // Synced servers run from the plugin: the file keeps only the ones this computer overrides or adds.
      if (runtimeMcp) withoutRuntimeServers(merged, cloud)
      return Buffer.from(rewriteConfig(old.toString(), merged as never))
    } catch {
      // An unreadable local file is replaced, as before.
    }
  }
  const next = parseObject(incoming),
    existing = old ? parseObject(old) : {}
  const bridges = Array.isArray(existing.plugins) ? existing.plugins.filter(bridge) : []
  const plugins = [
    ...(Array.isArray(next.plugins) ? next.plugins.filter((p) => !bridge(p)) : []),
    // Older syncs could leave the same local entry twice; keep one.
    ...new Map(bridges.map((entry) => [JSON.stringify(entry), entry])).values(),
  ]
  if (!plugins.length && !('plugins' in next)) return incoming
  return Buffer.from(
    applyEdits(
      incoming.toString(),
      modify(incoming.toString(), ['plugins'], plugins, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
      }),
    ),
  )
}
const FORMAT = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } }
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
/**
 * Moves synced MCP servers out of an incoming main config so the plugin can
 * add them at runtime. Returns null when the config cannot be split safely;
 * the caller then writes the file unchanged, as before.
 */
export function splitRuntimeMcp(
  path: string,
  incoming: Buffer,
): { data: Buffer; mcp: RuntimeServers } | null {
  if (!config(path)) return null
  const mcp = parseObject(incoming).mcp
  if (mcp === undefined) return { data: incoming, mcp: { servers: {} } }
  if (!isObject(mcp)) return null
  const runtime = parseRuntimeMcp({ servers: mcp.servers ?? {}, timeout: mcp.timeout })
  if (!runtime) return null
  if (mcp.servers === undefined) return { data: incoming, mcp: runtime }
  let text = incoming.toString()
  text = applyEdits(text, modify(text, ['mcp', 'servers'], undefined, FORMAT))
  const rest = parseObject(Buffer.from(text)).mcp
  if (isObject(rest) && !Object.keys(rest).length)
    text = applyEdits(text, modify(text, ['mcp'], undefined, FORMAT))
  return { data: Buffer.from(text), mcp: runtime }
}
/**
 * Shows runtime MCP servers in a main config read for the manager, so a
 * pull or import still sees them. Servers in the file take precedence.
 */
export function withRuntimeMcp(path: string, data: Buffer, servers: Record<string, unknown>) {
  if (!config(path) || !Object.keys(servers).length) return data
  let value: Record<string, unknown>
  try {
    value = parseObject(data)
  } catch {
    return data
  }
  const local = isObject(value.mcp) && isObject(value.mcp.servers) ? value.mcp.servers : {}
  let text = data.toString()
  for (const [name, server] of Object.entries(servers)) {
    if (Object.hasOwn(local, name)) continue
    text = applyEdits(text, modify(text, ['mcp', 'servers', name], server, FORMAT))
  }
  return Buffer.from(text)
}
async function atomic(path: string, data: Buffer) {
  await safeDirectory(dirname(path), true)
  const tmp = join(dirname(path), `.osb-${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: 'wx' })
    await rename(tmp, path)
  } finally {
    await unlink(tmp).catch(() => {})
  }
}
const LEGACY_BACKUP = /^\.(osb-backup-\d+-[a-f0-9-]+|osbplugin-backup-\d+)$/
/** Path of the single backup kept for a config file, outside the config folder. */
export function backupPath(path: string) {
  const full = resolve(path)
  const name = full.slice(dirname(full).length + 1)
  return join(enrollmentDirectory(), 'backups', `${digest(full).slice(0, 16)}-${name}`)
}
// Keep one backup per file in the enrollment folder and remove the
// timestamped copies older versions left next to the config.
async function backup(path: string, data: Buffer) {
  const target = backupPath(path)
  await safeDirectory(dirname(target), true)
  const tmp = `${target}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: 'wx' })
    await rename(tmp, target)
  } finally {
    await unlink(tmp).catch(() => {})
  }
  await removeLegacyBackups(path)
}
export async function removeLegacyBackups(path: string) {
  const dir = dirname(resolve(path)),
    prefix = resolve(path).slice(dir.length + 1)
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.startsWith(prefix) || !LEGACY_BACKUP.test(name.slice(prefix.length))) continue
    const p = join(dir, name),
      s = await stat(p)
    if (s?.isFile() && s.nlink === 1) await unlink(p).catch(() => {})
  }
}
async function replace(path: string, old: Buffer | null, data: Buffer | null) {
  const now = await safeRead(path)
  if ((now === null) !== (old === null) || (now && old && !now.equals(old)))
    throw new Error('concurrent edit')
  if (old && data && old.equals(data)) return
  if (old) await backup(path, old)
  if (data) await atomic(path, data)
  else if (old) await unlink(path)
}
export async function writeManagedFile(root: string, path: string, content: string) {
  if (!safePath(path)) throw new Error('unsafe path')
  const old = await safeRead(join(root, path))
  // Saved from the editor for this computer: the file as written, not a merge.
  await replace(join(root, path), old, target(path, Buffer.from(content), old, undefined, false))
}
async function download(enrollment: Enrollment, file: FileEntry) {
  try {
    const response = await fetch(
      new URL(`/api/sync/blobs/${file.sha256}`, normalizeHost(enrollment.host)),
      {
        headers: { Authorization: `Bearer ${enrollment.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      },
    )
    if (!response.ok || !response.body) throw new Error()
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        length += value.length
        if (length > file.size) throw new Error()
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    const data = Buffer.concat(chunks)
    if (data.length !== file.size || digest(data) !== file.sha256) throw new Error()
    return data
  } catch {
    throw new Error('blob_fetch_failed')
  }
}
function validate(frame: ManagedSnapshot) {
  validatePatterns(frame.patterns)
  if (
    !Number.isSafeInteger(frame.revision) ||
    frame.revision < 0 ||
    !Array.isArray(frame.files) ||
    frame.files.length > 3000
  )
    throw new Error('invalid frame')
  let total = 0
  const paths = new Set<string>()
  for (const f of frame.files) {
    const key = f.path?.toLowerCase()
    if (
      !safePath(f.path) ||
      !validDigest(f.sha256) ||
      !Number.isSafeInteger(f.size) ||
      f.size < 0 ||
      f.size > MiB ||
      paths.has(key)
    )
      throw new Error('invalid manifest')
    paths.add(key)
    total += f.size
  }
  if (
    total > 64 * MiB ||
    (frame.force !== undefined &&
      (!Array.isArray(frame.force) ||
        frame.force.length > 3000 ||
        !frame.force.every((f) => f && safePath(f.path) && validDigest(f.sha256))))
  )
    throw new Error('invalid manifest')
}
function recordKey(root: string, host: string) {
  return digest(`${normalizeHost(host)}\n${resolve(root)}`)
}
export async function credentialRecords(
  root: string,
  host: string,
): Promise<Record<string, CredentialRecord>> {
  const data = await safeRead(
    join(enrollmentDirectory(), `sync-${recordKey(root, host)}.json`),
    4 * MiB,
  )
  return data ? (JSON.parse(data.toString()).credentials ?? {}) : {}
}
let queue = Promise.resolve<unknown>(undefined)
export function applyManagedSettings(
  ctx: Plugin.Context,
  root: string,
  frame: ManagedSnapshot,
  enrollment: Enrollment,
  syncAuth: boolean,
  options: ApplyOptions = {},
): Promise<SyncResult> {
  // Synced MCP servers are added at runtime instead of written to the file.
  const runtime = async (path: string, downloaded: Buffer) => {
    if (!options.mcp || !config(path)) return { incoming: downloaded, mcp: undefined }
    const split = splitRuntimeMcp(path, downloaded)
    // Malformed servers stay in the file, as before, so OpenCode reports them.
    return { incoming: split?.data ?? downloaded, mcp: split?.mcp ?? { servers: {} } }
  }
  const shown = (path: string, data: Buffer) => (options.view ? options.view(path, data) : data)
  const stamp = (path: string, data: Buffer) => fileEntry(path, shown(path, data))
  const reviewed = (path: string, data: Buffer) => digest(shown(path, data))
  const task = queue.then(async () => {
    const result: SyncResult = { error: null, conflicts: [] }
    let changed = false
    let mcpChanged = false
    const key = digest(`${normalizeHost(enrollment.host)}\n${resolve(root)}`),
      dir = resolve(enrollmentDirectory()),
      record = join(dir, `sync-${key}.json`),
      lock = join(dir, `sync-${digest(resolve(root))}.lock`)
    let owned = false
    try {
      validate(frame)
      await safeDirectory(dir, true)
      const deadline = Date.now() + 30_000
      while (!owned) {
        try {
          await writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
          owned = true
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
          const s = await stat(lock)
          if (s && (!s.isFile() || s.nlink !== 1)) throw e
          if (Date.now() >= deadline) throw e
          // Do not steal a potentially active lock based solely on its age.
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
      }
      const data = await safeRead(record, 4 * MiB)
      const state: RecordState = { files: Object.create(null), credentials: Object.create(null) }
      if (data) {
        const previous = JSON.parse(data.toString())
        for (const [p, v] of Object.entries(previous.files ?? {}))
          if (safePath(p)) state.files[p] = v as FileRecord
        Object.assign(state.credentials, previous.credentials ?? {})
      }
      const force = new Map((frame.force ?? []).map((f) => [f.path, f.sha256])),
        present = new Set(frame.files.map((f) => f.path))
      for (const f of frame.files) {
        try {
          let localPath = f.path
          if (f.path === 'opencode.json' && !present.has('opencode.jsonc')) {
            const json = await safeRead(join(root, 'opencode.json'))
            const jsonc = await safeRead(join(root, 'opencode.jsonc'))
            if (jsonc && !json) localPath = 'opencode.jsonc'
            else if (json && jsonc) {
              // Both files participate in OpenCode's configuration. Never silently
              // leave an overriding file behind; require review of both copies.
              if (
                force.get('opencode.json') !== reviewed('opencode.json', json) ||
                force.get('opencode.jsonc') !== reviewed('opencode.jsonc', jsonc)
              ) {
                result.conflicts.push(stamp('opencode.json', json), stamp('opencode.jsonc', jsonc))
                continue
              }
              const { incoming, mcp } = await runtime(
                'opencode.jsonc',
                await download(enrollment, f),
              )
              if (mcp && (await options.mcp!(mcp))) mcpChanged = true
              const bridges = [json, jsonc].flatMap((data) => {
                const plugins = parseObject(data).plugins
                return Array.isArray(plugins) ? plugins.filter(bridge) : []
              })
              const entries = [
                ...new Map(bridges.map((entry) => [JSON.stringify(entry), entry])).values(),
              ]
              const next = target(
                'opencode.jsonc',
                incoming,
                Buffer.from(JSON.stringify({ plugins: entries })),
              )
              await replace(join(root, 'opencode.jsonc'), jsonc, next)
              await replace(join(root, 'opencode.json'), json, null)
              delete state.files['opencode.json']
              state.files['opencode.jsonc'] = {
                manifest: f.sha256,
                local: semantic('opencode.jsonc', next),
                ...(mcp ? { runtimeMcp: true as const } : {}),
              }
              present.add('opencode.jsonc')
              changed = true
              continue
            }
            present.add(localPath)
          }
          const path = join(root, localPath),
            old = await safeRead(path),
            rec = state.files[localPath],
            local = old && semantic(localPath, old)
          // Configs written before runtime MCP still contain synced servers: move them once.
          const migrate = !!options.mcp && config(localPath) && !rec?.runtimeMcp
          if (old && rec?.manifest === f.sha256 && rec.local === local && !migrate) continue
          const downloaded = await download(enrollment, f)
          const { incoming, mcp } = await runtime(localPath, downloaded)
          // Before the first merge, servers equal to the cloud's (now runtime) count as synced.
          const next = mcp
            ? target(localPath, downloaded, old, rec?.cloud, true, true)
            : target(localPath, incoming, old, rec?.cloud)
          const nextHash = semantic(localPath, next)
          if (
            old &&
            // Main configs merge key by key: local keys stay, so no conflict to review.
            !config(localPath) &&
            local !== nextHash &&
            // A file already matching the shared copy, servers included, is not a local edit.
            (!mcp || local !== semantic(localPath, target(localPath, downloaded, old))) &&
            rec?.local !== local &&
            rec?.local !== previousSemantic(localPath, old) &&
            !emptyConfig(f.path, old) &&
            force.get(localPath) !== reviewed(localPath, old)
          ) {
            result.conflicts.push(stamp(localPath, old))
            continue
          }
          // Register servers before the file loses them, so a config watcher reload keeps them.
          if (mcp && (await options.mcp!(mcp))) mcpChanged = true
          if (!old || local !== nextHash) {
            await replace(path, old, next)
            changed = true
          }
          state.files[localPath] = {
            manifest: f.sha256,
            local: nextHash,
            skill: f.skill,
            ...(mcp ? { runtimeMcp: true as const } : {}),
            ...(config(localPath) ? { cloud: cloudCopy(localPath, downloaded) } : {}),
          }
        } catch (e) {
          result.error =
            (e as Error).message === 'blob_fetch_failed' ? 'blob_fetch_failed' : 'apply_failed'
        }
      }
      for (const [p, rec] of Object.entries(state.files)) {
        if (present.has(p)) continue
        try {
          if (config(p) || (!rec.skill && !matches(p, frame.patterns))) {
            delete state.files[p]
            continue
          }
          const path = join(root, p),
            old = await safeRead(path)
          if (old) {
            if (semantic(p, old) !== rec.local && force.get(p) !== reviewed(p, old)) {
              result.conflicts.push(stamp(p, old))
              continue
            }
            await replace(path, old, null)
            changed = true
          }
          delete state.files[p]
        } catch {
          result.error = 'apply_failed'
        }
      }
      // The shared config no longer includes a main config: stop its runtime servers.
      if (options.mcp && !frame.files.some((f) => config(f.path))) {
        try {
          if (await options.mcp({ servers: {} })) mcpChanged = true
        } catch {
          result.error = 'apply_failed'
        }
      }
      if (syncAuth && frame.credentials !== undefined) {
        const err = await applyCredentials(ctx, frame.credentials, state.credentials)
        result.error ??= err
      }
      // Keep existing credential bookkeeping when auth sync is not opted in, without interpreting it.
      await atomic(record, Buffer.from(JSON.stringify(state)))
    } catch {
      result.error = 'apply_failed'
    } finally {
      if (owned) await unlink(lock).catch(() => {})
    }
    const reload =
      options.reload ??
      (async (pick: (c: Plugin.Context) => Reloadable[]) => {
        await Promise.allSettled(pick(ctx).map(async (domain) => domain.reload()))
      })
    if (changed)
      await reload((c) => [c.skill, c.agent, c.command, c.mcp, c.provider, c.model]).catch(() => {})
    else if (mcpChanged) await reload((c) => [c.mcp]).catch(() => {})
    return result
  })
  queue = task.catch(() => {})
  return task
}
