import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export type Enrollment = {
  host: string
  location: string
  clientId: string
  token: string
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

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

function enrollmentFile(host: string, location: string): string {
  const key = createHash('sha256')
    .update(`${normalizeHost(host)}\n${normalizeLocation(location)}`)
    .digest('hex')

  return join(enrollmentDirectory(), `${key}.json`)
}

export function environmentEnrollment(location: string): Enrollment | null {
  const host = process.env.OSB_MANAGER_URL
  const token = process.env.OSB_CLIENT_TOKEN
  const workspace = process.env.OSB_WORKSPACE

  if (!host || !token) {
    return null
  }

  if (workspace && normalizeLocation(workspace) !== normalizeLocation(location)) {
    return null
  }

  return {
    host: normalizeHost(host),
    location: normalizeLocation(location),
    clientId: 'sandbox',
    token,
  }
}

export async function loadEnrollment(host: string, location: string): Promise<Enrollment | null> {
  try {
    const raw = await readFile(enrollmentFile(host, location), 'utf8')
    const value = JSON.parse(raw) as Partial<Enrollment>

    if (
      value.host !== normalizeHost(host) ||
      value.location !== normalizeLocation(location) ||
      typeof value.clientId !== 'string' ||
      typeof value.token !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.token)
    ) {
      return null
    }

    return value as Enrollment
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }
}

export async function saveEnrollment(enrollment: Enrollment): Promise<void> {
  const value: Enrollment = {
    ...enrollment,
    host: normalizeHost(enrollment.host),
    location: normalizeLocation(enrollment.location),
  }
  const file = enrollmentFile(value.host, value.location)
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`

  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' })
  await rename(temporary, file)
  await chmod(file, 0o600).catch(() => undefined)
}

export async function deleteEnrollment(host: string, location: string): Promise<void> {
  await rm(enrollmentFile(host, location), { force: true })
}
