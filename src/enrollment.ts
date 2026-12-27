import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export type Enrollment = {
  host: string
  location: string
  clientId: string
  token: string
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const TOKEN = /^[a-f0-9]{64}$/

export function normalizeHost(value: string): string {
  const url = new URL(value)
  const hasExtraParts =
    url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')

  if (hasExtraParts) {
    throw new Error('Host must be an origin such as https://example.com')
  }

  const trustedHttp =
    url.protocol === 'http:' &&
    (LOCAL_HOSTS.has(url.hostname) || process.env.OSB_TRUST_INTERNAL_HTTP === '1')

  if (url.protocol !== 'https:' && !trustedHttp) {
    throw new Error('Use HTTPS for a remote manager')
  }

  return url.origin
}

export function normalizeLocation(location: string): string {
  return resolve(location)
}

export function enrollmentDirectory(): string {
  return process.env.OSB_ENROLLMENT_DIR ?? join(homedir(), '.osbplugin')
}

/** Where OpenCode keeps its sessions. Every OpenCode process using it is one computer. */
export function dataDirectory(): string {
  return resolve(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'opencode')
}

/** The folder reported to the manager for this computer. */
export function computerLocation(): string {
  return normalizeLocation(process.env.OSB_WORKSPACE || homedir())
}

/** Names this computer's enrollment and connection lock for one manager. */
export function computerKey(host: string): string {
  return createHash('sha256')
    .update(`${normalizeHost(host)}\n${dataDirectory()}`)
    .digest('hex')
}

function computerFile(host: string): string {
  return join(enrollmentDirectory(), `computer-${computerKey(host)}.json`)
}

/** Plugin 0.2.110 and older enrolled every OpenCode location separately. */
function legacyFile(host: string, location: string): string {
  const key = createHash('sha256')
    .update(`${normalizeHost(host)}\n${normalizeLocation(location)}`)
    .digest('hex')

  return join(enrollmentDirectory(), `${key}.json`)
}

export function environmentEnrollment(): Enrollment | null {
  const host = process.env.OSB_MANAGER_URL
  const token = process.env.OSB_CLIENT_TOKEN

  if (!host || !token) {
    return null
  }

  return {
    host: normalizeHost(host),
    location: computerLocation(),
    clientId: 'sandbox',
    token,
  }
}

function parse(raw: string, host: string): Enrollment | null {
  const value = JSON.parse(raw) as Partial<Enrollment>
  if (
    value.host !== normalizeHost(host) ||
    typeof value.location !== 'string' ||
    typeof value.clientId !== 'string' ||
    typeof value.token !== 'string' ||
    !TOKEN.test(value.token)
  ) {
    return null
  }
  return {
    host: value.host,
    location: value.location,
    clientId: value.clientId,
    token: value.token,
  }
}

async function readEnrollment(file: string, host: string): Promise<Enrollment | null> {
  try {
    return parse(await readFile(file, 'utf8'), host)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
      return null
    }
    throw error
  }
}

async function writeEnrollment(file: string, enrollment: Enrollment): Promise<void> {
  const value: Enrollment = {
    host: normalizeHost(enrollment.host),
    location: normalizeLocation(enrollment.location),
    clientId: enrollment.clientId,
    token: enrollment.token,
  }
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`

  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' })
  await rename(temporary, file)
  await chmod(file, 0o600).catch(() => undefined)
}

function migratedFile(host: string): string {
  return join(enrollmentDirectory(), `computer-${computerKey(host)}.migrated`)
}

/**
 * Whether per-location enrollments were already adopted or replaced. After
 * that they are never used again, so a revoked computer does not silently
 * reconnect with an old location's token.
 */
export async function migrated(host: string): Promise<boolean> {
  return stat(migratedFile(host)).then(
    () => true,
    () => false,
  )
}

export async function markMigrated(host: string): Promise<void> {
  await mkdir(enrollmentDirectory(), { recursive: true, mode: 0o700 })
  await writeFile(migratedFile(host), '', { mode: 0o600 })
}

export function loadComputerEnrollment(host: string): Promise<Enrollment | null> {
  return readEnrollment(computerFile(host), host)
}

export function saveComputerEnrollment(enrollment: Enrollment): Promise<void> {
  return writeEnrollment(computerFile(enrollment.host), enrollment)
}

/** Forgets a revoked token, unless another process already saved a newer one. */
export async function forgetComputerEnrollment(host: string, token: string): Promise<void> {
  const saved = await loadComputerEnrollment(host).catch(() => null)
  if (saved?.token === token) await rm(computerFile(host), { force: true })
}

/** The one-time setup code the installer left for this manager (`setup --code`). */
function setupCodeFile(host: string): string {
  const key = createHash('sha256').update(normalizeHost(host)).digest('hex')
  return join(enrollmentDirectory(), `setup-${key}.json`)
}

const SETUP_CODE = /^\d{6}$/
/** Setup codes live 10 minutes on the manager; an older file is useless. */
const SETUP_CODE_MAX_AGE_MS = 15 * 60 * 1000

/**
 * Takes the setup code the installer saved, at most once: the file is removed
 * before the code is used, so two OpenCode processes cannot both spend it.
 */
export async function takeSetupCode(host: string): Promise<string | null> {
  const file = setupCodeFile(host)
  // Exclusive create is atomic on every platform (rename is not on Windows:
  // two renames of one file can both succeed). Whoever creates the claim owns
  // the code; a claim left by a crash goes stale with the code.
  const claim = `${file}.claim`
  try {
    const info = await stat(claim)
    if (Date.now() - info.mtimeMs > SETUP_CODE_MAX_AGE_MS) await rm(claim, { force: true })
  } catch {
    // No claim yet.
  }
  try {
    await writeFile(claim, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch {
    return null
  }
  try {
    const info = await stat(file)
    const raw = await readFile(file, 'utf8')
    await rm(file, { force: true })
    if (Date.now() - info.mtimeMs > SETUP_CODE_MAX_AGE_MS) return null
    const value = JSON.parse(raw) as { origin?: unknown; code?: unknown }
    if (value.origin !== normalizeHost(host) || typeof value.code !== 'string') return null
    return SETUP_CODE.test(value.code) ? value.code : null
  } catch {
    return null
  } finally {
    await rm(claim, { force: true })
  }
}

export type LegacyEnrollment = Enrollment & { file: string; modified: number }

/** Per-location enrollments for this manager left by plugin 0.2.110 and older. */
export async function legacyEnrollments(host: string): Promise<LegacyEnrollment[]> {
  const dir = enrollmentDirectory()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const found: LegacyEnrollment[] = []
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
    const file = join(dir, name)
    try {
      const enrollment = await readEnrollment(file, host)
      // Only files at the name their own host and location give.
      if (!enrollment || legacyFile(host, enrollment.location) !== file) continue
      found.push({ ...enrollment, file, modified: (await stat(file)).mtimeMs })
    } catch {
      // Unreadable files are left alone.
    }
  }
  return found
}

/**
 * The legacy enrollment to keep as the computer's: the one for the home
 * folder, which is the location newer plugins report, else the newest.
 */
export function pickLegacy(found: LegacyEnrollment[]): LegacyEnrollment | null {
  const home = computerLocation()
  return (
    found.find((e) => normalizeLocation(e.location) === home) ??
    [...found].sort((a, b) => b.modified - a.modified)[0] ??
    null
  )
}

export async function removeLegacy(found: LegacyEnrollment[]): Promise<void> {
  await Promise.all(found.map((e) => rm(e.file, { force: true })))
}
