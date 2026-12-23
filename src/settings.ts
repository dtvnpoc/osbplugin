import type { Plugin } from '@opencode/plugin'
import { parse, modify, applyEdits, type ParseError } from 'jsonc-parser'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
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
type FileRecord = { manifest: string; local: string; skill?: string }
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
export async function scan(root: string, input: unknown) {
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
        const data = await safeRead(join(root, path))
        if (!data) continue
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
export async function readPaths(root: string, paths: unknown) {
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
function target(path: string, incoming: Buffer, old: Buffer | null) {
  if (!config(path)) return incoming
  const next = parseObject(incoming),
    existing = old ? parseObject(old) : {}
  const plugins = [
    ...(Array.isArray(next.plugins) ? next.plugins.filter((p) => !bridge(p)) : []),
    ...(Array.isArray(existing.plugins) ? existing.plugins.filter(bridge) : []),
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
  await replace(join(root, path), old, target(path, Buffer.from(content), old))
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
): Promise<SyncResult> {
  const task = queue.then(async () => {
    const result: SyncResult = { error: null, conflicts: [] }
    let changed = false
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
                force.get('opencode.json') !== digest(json) ||
                force.get('opencode.jsonc') !== digest(jsonc)
              ) {
                result.conflicts.push(
                  fileEntry('opencode.json', json),
                  fileEntry('opencode.jsonc', jsonc),
                )
                continue
              }
              const incoming = await download(enrollment, f)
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
          if (old && rec?.manifest === f.sha256 && rec.local === local) continue
          const incoming = await download(enrollment, f)
          const next = target(localPath, incoming, old)
          const nextHash = semantic(localPath, next)
          if (
            old &&
            local !== nextHash &&
            rec?.local !== local &&
            rec?.local !== previousSemantic(localPath, old) &&
            !emptyConfig(f.path, old) &&
            force.get(localPath) !== digest(old)
          ) {
            result.conflicts.push(fileEntry(localPath, old))
            continue
          }
          if (!old || local !== nextHash) {
            await replace(path, old, next)
            changed = true
          }
          state.files[localPath] = { manifest: f.sha256, local: nextHash, skill: f.skill }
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
            if (semantic(p, old) !== rec.local && force.get(p) !== digest(old)) {
              result.conflicts.push(fileEntry(p, old))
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
    if (changed)
      await Promise.allSettled(
        [ctx.skill, ctx.agent, ctx.command, ctx.mcp, ctx.provider, ctx.model].map(async (domain) =>
          domain.reload(),
        ),
      )
    return result
  })
  queue = task.catch(() => {})
  return task
}
