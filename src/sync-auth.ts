import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Plugin } from '@opencode/plugin'
import { enrollmentDirectory, normalizeHost } from './enrollment.js'

export type Credential = {
  id: string
  integrationID: string
  label: string
  active: boolean
  value: { type: string; [key: string]: unknown }
}
export type CredentialRecord = {
  hash: string
  created: boolean
  localID?: string
  retired?: string[]
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    )
  return value
}
const hash = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')
async function safeLocalFile(path: string, max: number) {
  const full = resolve(path)
  const ancestors: string[] = []
  let parent = dirname(full)
  while (true) {
    ancestors.push(parent)
    const next = dirname(parent)
    if (next === parent) break
    parent = next
  }
  for (const ancestor of ancestors.reverse()) {
    const info = await lstat(ancestor)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('unsafe path')
  }
  const info = await lstat(full)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > max)
    throw new Error('unsafe file')
  return readFile(full, 'utf8')
}
export async function authOptedIn(host: string, syncEnabled: boolean): Promise<boolean> {
  if (!syncEnabled) return false
  const origin = normalizeHost(host)
  if (process.env.OSB_SYNC_AUTH === '1' && process.env.OSB_MANAGER_URL) {
    try {
      if (normalizeHost(process.env.OSB_MANAGER_URL) === origin) return true
    } catch {}
  }
  try {
    const key = createHash('sha256').update(origin).digest('hex')
    return (
      (await safeLocalFile(join(enrollmentDirectory(), `sync-auth-${key}.json`), 1024)).trim() ===
      JSON.stringify({ origin })
    )
  } catch {
    return false
  }
}
function localOrigin(value: string) {
  const url = new URL(value)
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('credentials_unavailable')
  return url.origin
}
function argvOption(name: string) {
  const args = process.argv.slice(2)
  const index = args.indexOf(name)
  return index >= 0
    ? args[index + 1]
    : args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1)
}
export async function ownServer(): Promise<{ origin: string; password: string }> {
  try {
    const service = JSON.parse(
      await safeLocalFile(
        join(
          process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'),
          'opencode',
          'service.json',
        ),
        16384,
      ),
    )
    if (service.pid === process.pid && typeof service.password === 'string' && service.password)
      return { origin: localOrigin(service.url), password: service.password }
  } catch {}
  // `serve --service` takes port and password from its service config (a
  // sandbox's fixed one), and registers only once it listens.
  if (process.argv.includes('--service')) {
    try {
      const config = JSON.parse(
        await safeLocalFile(
          join(
            process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
            'opencode',
            'service.json',
          ),
          16384,
        ),
      )
      if (
        Number.isInteger(config.port) &&
        config.port > 0 &&
        config.port < 65536 &&
        typeof config.password === 'string' &&
        config.password
      ) {
        const host =
          typeof config.hostname === 'string' && /^[\w.-]+$/.test(config.hostname)
            ? config.hostname
            : '127.0.0.1'
        const local = host === '0.0.0.0' || host === 'localhost' ? '127.0.0.1' : host
        return { origin: localOrigin(`http://${local}:${config.port}`), password: config.password }
      }
    } catch {}
  }
  const port = argvOption('--port'),
    hostname = argvOption('--hostname'),
    password = process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD
  if (!process.argv.includes('serve') || !port || !/^\d{1,5}$/.test(port) || !password)
    throw new Error('credentials_unavailable')
  const host =
    hostname === undefined ||
    hostname === '0.0.0.0' ||
    hostname === '::' ||
    hostname === 'localhost'
      ? '127.0.0.1'
      : hostname === '::1'
        ? '[::1]'
        : hostname
  return { origin: localOrigin(`http://${host}:${port}`), password }
}
function validCredential(c: Credential): boolean {
  return (
    !!c &&
    typeof c.id === 'string' &&
    /^cred_[A-Za-z0-9_.-]{1,200}$/.test(c.id) &&
    typeof c.integrationID === 'string' &&
    c.integrationID.length > 0 &&
    c.integrationID.length <= 256 &&
    typeof c.label === 'string' &&
    typeof c.active === 'boolean' &&
    !!c.value &&
    Buffer.byteLength(JSON.stringify(c.value)) <= 65536 &&
    ((c.value.type === 'key' && typeof c.value.key === 'string') ||
      (c.value.type === 'external' && typeof c.value.methodID === 'string') ||
      (c.value.type === 'oauth' &&
        typeof c.value.methodID === 'string' &&
        typeof c.value.refresh === 'string' &&
        typeof c.value.access === 'string' &&
        typeof c.value.expires === 'number' &&
        Number.isSafeInteger(c.value.expires) &&
        c.value.expires >= 0))
  )
}
function validate(credentials: Credential[]) {
  if (
    !Array.isArray(credentials) ||
    credentials.length > 128 ||
    !credentials.every(validCredential) ||
    new Set(credentials.map((c) => c.id)).size !== credentials.length ||
    Buffer.byteLength(JSON.stringify(credentials)) > 768 * 1024
  )
    throw new Error('credentials_failed')
}
// Official OpenCode 2.6.7 credential HTTP API, as declared in @opencode/protocol.
async function client() {
  const { origin, password } = await ownServer()
  const request = async (method: string, path: string, body?: unknown) => {
    try {
      const response = await fetch(origin + path, {
        method,
        headers: {
          Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      })
      if (!response.ok) throw new Error()
      if (method === 'GET') {
        const reader = response.body?.getReader()
        if (!reader) throw new Error()
        const chunks: Uint8Array[] = []
        let n = 0
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            n += value.length
            if (n > 1024 * 1024) throw new Error()
            chunks.push(value)
          }
        } finally {
          await reader.cancel().catch(() => {})
        }
        return JSON.parse(Buffer.concat(chunks).toString()).data
      }
      await response.body?.cancel().catch(() => {})
    } catch {
      throw new Error(method === 'GET' ? 'credentials_unavailable' : 'credentials_failed')
    }
  }
  return {
    list: async () => {
      const data = (await request('GET', '/api/credential')) as Credential[]
      validate(data)
      return data
    },
    create: (c: Credential, activate: boolean) =>
      request('POST', '/api/credential', {
        id: c.id,
        integrationID: c.integrationID,
        label: c.label,
        value: c.value,
        activate,
      }),
    remove: (id: string) => request('DELETE', `/api/credential/${encodeURIComponent(id)}`),
  }
}
export async function pullCredentials(
  ctx: Plugin.Context,
  records: Record<string, CredentialRecord> = {},
) {
  try {
    const api = await client(),
      aliases = new Map<string, string>(),
      retired = new Set<string>()
    for (const [id, rec] of Object.entries(records)) {
      if (rec.localID) aliases.set(rec.localID, id)
      for (const alias of rec.retired ?? []) retired.add(alias)
    }
    return {
      credentials: await Promise.all(
        (await api.list())
          .filter((c) => !retired.has(c.id))
          .map(async (c) => ({
            ...c,
            id: aliases.get(c.id) ?? c.id,
            integrationName: await ctx.integration
              .get({ integrationID: c.integrationID })
              .then((r) => r.data.name)
              .catch(() => null),
          })),
      ),
    }
  } catch {
    throw new Error('credentials_unavailable')
  }
}
export async function applyCredentials(
  ctx: Plugin.Context,
  incoming: Credential[],
  records: Record<string, CredentialRecord>,
): Promise<string | null> {
  let changed = false,
    error: string | null = null
  try {
    validate(incoming)
    if (!incoming.length && !Object.keys(records).length) return null
    const api = await client(),
      local = new Map((await api.list()).map((c) => [c.id, c])),
      present = new Set(incoming.map((c) => c.id))
    for (const c of incoming) {
      const next = hash(c.value),
        rec = records[c.id],
        old = local.get(rec?.localID ?? c.id)
      if (rec?.hash === next) continue
      if (!old) {
        const same = [...local.values()].find(
          (v) =>
            !present.has(v.id) &&
            v.integrationID === c.integrationID &&
            hash(v.value) === next &&
            !Object.entries(records).some(([id, r]) => (r.localID ?? id) === v.id),
        )
        if (same) {
          records[c.id] = { hash: next, created: false, localID: same.id }
          continue
        }
      }
      if (old) {
        if (old.integrationID !== c.integrationID) {
          error = 'credentials_failed'
          continue
        }
        if (hash(old.value) === next) {
          records[c.id] = { ...rec, hash: next, created: rec?.created ?? false }
          continue
        }
        if (
          old.value.type === 'oauth' &&
          c.value.type === 'oauth' &&
          Number(old.value.expires) > Number(c.value.expires)
        )
          continue
        // Rotate only an unchanged API key created by this plugin.
        if (
          !rec?.created ||
          hash(old.value) !== rec.hash ||
          old.value.type !== 'key' ||
          c.value.type !== 'key'
        ) {
          error = 'credentials_failed'
          continue
        }
        const replacement = { ...c, id: `cred_osb_${randomUUID()}` }
        try {
          const fresh = (await api.list()).find((v) => v.id === old.id)
          if (!fresh || hash(fresh.value) !== rec.hash || fresh.integrationID !== c.integrationID) {
            error = 'credentials_failed'
            continue
          }
          await api.create(replacement, fresh.active)
          changed = true
          records[c.id] = {
            hash: next,
            created: true,
            localID: replacement.id,
            retired: [...(rec.retired ?? [])],
          }
          local.set(replacement.id, { ...replacement, active: fresh.active })
          const prior = (await api.list()).find((v) => v.id === old.id)
          if (prior && prior.value.type === 'key' && hash(prior.value) === rec.hash) {
            records[c.id].retired!.push(old.id)
            await api.remove(old.id)
            local.delete(old.id)
          } else if (prior) {
            error = 'credentials_failed'
          }
        } catch {
          error = 'credentials_failed'
        }
        continue
      }
      // Do not switch an unrelated active account, even if the manager's copy is active.
      const activate =
        c.active &&
        ![...local.values()].some((v) => v.integrationID === c.integrationID && v.active)
      try {
        await api.create(c, activate)
        records[c.id] = { hash: next, created: true }
        local.set(c.id, { ...c, active: activate })
        changed = true
      } catch {
        error = 'credentials_failed'
      }
    }
    for (const [id, rec] of Object.entries(records)) {
      if (present.has(id)) continue
      const old = local.get(rec.localID ?? id)
      if (!rec.created || !old) {
        delete records[id]
        continue
      }
      // Never delete a refreshed/edited account or revoke shared OAuth tokens.
      if (old.value.type !== 'key' || hash(old.value) !== rec.hash) {
        delete records[id]
        continue
      }
      try {
        const fresh = (await api.list()).find((v) => v.id === old.id)
        if (fresh && (fresh.value.type !== 'key' || hash(fresh.value) !== rec.hash)) {
          delete records[id]
          continue
        }
        if (fresh) await api.remove(old.id)
        delete records[id]
        changed = true
      } catch {
        error = 'credentials_failed'
      }
    }
  } catch (e) {
    error =
      (e as Error).message === 'credentials_unavailable'
        ? 'credentials_unavailable'
        : 'credentials_failed'
  }
  if (changed)
    await Promise.allSettled([ctx.provider, ctx.mcp].map(async (domain) => domain.reload()))
  return error
}
