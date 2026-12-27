import { setTimeout as delay } from 'node:timers/promises'

const CLIENT_ID = 'osbplugin'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

export type DeviceAuthorization = {
  deviceCode: string
  userCode: string
  verificationUri: string
  expiresAt: number
  intervalMs: number
}

export type IssuedToken = {
  accessToken: string
  clientId: string
}

type OAuthResponse = Record<string, unknown>

async function postForm(host: string, path: string, fields: Record<string, string>) {
  const response = await fetch(`${host}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  const data = (await response.json().catch(() => ({}))) as OAuthResponse
  return { ok: response.ok, data }
}

function text(data: OAuthResponse, key: string): string {
  const value = data[key]
  if (typeof value !== 'string' || !value) {
    throw new Error('Manager returned an invalid device authorization response')
  }
  return value
}

export async function requestDeviceCode(
  host: string,
  name: string,
  location: string,
): Promise<DeviceAuthorization> {
  const { ok, data } = await postForm(host, '/oauth/device/code', {
    client_id: CLIENT_ID,
    name,
    location,
  })

  if (!ok) {
    throw new Error(typeof data.error === 'string' ? data.error : 'Could not start authorization')
  }

  const verificationUri = new URL(text(data, 'verification_uri_complete'))
  if (verificationUri.origin !== host) {
    throw new Error('Manager returned a verification URL for another host')
  }

  const expiresIn = Number(data.expires_in)
  const interval = Number(data.interval)

  return {
    deviceCode: text(data, 'device_code'),
    userCode: text(data, 'user_code'),
    verificationUri: verificationUri.toString(),
    expiresAt: Date.now() + Math.max(1, expiresIn) * 1000,
    intervalMs: Math.max(5, Number.isFinite(interval) ? interval : 5) * 1000,
  }
}

/**
 * Enrolls with a one-time setup code from the manager's Connect page: no
 * approval step, the token comes back at once. Null when the code was not
 * accepted (expired or used), so the caller falls back to the device flow.
 */
export async function enrollWithSetupCode(
  host: string,
  name: string,
  location: string,
  code: string,
): Promise<IssuedToken | null> {
  const { ok, data } = await postForm(host, '/oauth/device/code', {
    client_id: CLIENT_ID,
    name,
    location,
    setup_code: code,
  })
  if (!ok || typeof data.access_token !== 'string') return null
  return { accessToken: text(data, 'access_token'), clientId: text(data, 'client_id') }
}

/**
 * Removes the client behind `token` from the manager. Used for enrollments
 * this computer no longer uses. Returns false when the manager could not be
 * reached, so the caller can try again later.
 */
export async function retireClient(host: string, token: string): Promise<boolean> {
  try {
    const response = await fetch(`${host}/api/client/retire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    await response.body?.cancel()
    // 401: already revoked. Anything else (an older manager without this
    // endpoint) leaves the entry for the admin and tries again next start.
    return response.ok || response.status === 401
  } catch {
    return false
  }
}

export async function waitForToken(
  host: string,
  authorization: DeviceAuthorization,
  signal?: AbortSignal,
): Promise<IssuedToken> {
  let intervalMs = authorization.intervalMs

  while (Date.now() < authorization.expiresAt) {
    await delay(intervalMs, undefined, { signal })

    const { ok, data } = await postForm(host, '/oauth/token', {
      client_id: CLIENT_ID,
      grant_type: DEVICE_GRANT,
      device_code: authorization.deviceCode,
    })

    if (ok) {
      return {
        accessToken: text(data, 'access_token'),
        clientId: text(data, 'client_id'),
      }
    }

    if (data.error === 'authorization_pending') {
      continue
    }

    if (data.error === 'slow_down') {
      intervalMs += 5_000
      continue
    }

    throw new Error(
      data.error === 'access_denied' ? 'Authorization was denied' : 'Authorization expired',
    )
  }

  throw new Error('Authorization expired')
}
