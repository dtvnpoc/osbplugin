import { Plugin } from '@opencode/plugin'
import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { requestDeviceCode, waitForToken } from './device-flow.js'
import {
  environmentEnrollment,
  loadEnrollment,
  normalizeHost,
  saveEnrollment,
  type Enrollment,
} from './enrollment.js'
import { callOpenCode } from './opencode-api.js'
import { ManagerConnection, type AuthorizationPrompt, type ConnectionStatus } from './rpc.js'
import { applyManagedSettings, type ManagedSnapshot } from './settings.js'

const MAX_FRAME_BYTES = 2 * 1024 * 1024
const MAX_RESPONSE_BYTES = MAX_FRAME_BYTES - 64 * 1024
const MAX_RECONNECT_MS = 60_000

function configRoot(): string {
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'opencode')
}

function hostOption(options: Record<string, unknown>): string | null {
  const configured = typeof options.host === 'string' ? options.host : process.env.OSB_MANAGER_URL
  return configured ? normalizeHost(configured) : null
}

function websocketUrl(host: string): string {
  const url = new URL('/ws/client', host)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

export default Plugin.define({
  id: 'osbplugin',
  async setup(ctx) {
    const location = ctx.location.directory
    const syncEnabled = ctx.options.sync === true || process.env.OSB_SYNC_CONFIG === '1'
    let host: string | null = null
    let status: ConnectionStatus = { state: 'unconfigured' }
    let socket: WebSocket | null = null
    let reconnectTimer: NodeJS.Timeout | null = null
    let reconnectDelay = 1_000
    let authorization: Promise<AuthorizationPrompt> | null = null
    let stopped = false
    const authAbort = new AbortController()

    const registration = await ctx.rpc.register(ManagerConnection, {
      status: async () => status,
      authorize: async (_input, context) => {
        if (!host) {
          return context.error('unavailable', 'Manager host is not configured', {
            reason: 'Run npx osbplugin install --host https://your-manager',
          })
        }
        authorization ??= startAuthorization(host).finally(() => {
          authorization = null
        })
        return authorization
      },
    })

    function setStatus(next: ConnectionStatus): void {
      status = host ? { ...next, host } : next
      void registration.events.emit('changed', {})
    }

    function scheduleReconnect(enrollment: Enrollment): void {
      if (stopped || reconnectTimer) {
        return
      }
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        connect(enrollment)
      }, reconnectDelay)
      reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_MS)
    }

    function send(value: unknown): void {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(value))
      }
    }

    async function handleSettings(frame: ManagedSnapshot): Promise<void> {
      try {
        await applyManagedSettings(ctx, configRoot(), frame, syncEnabled)
        send({ type: 'settings_applied', revision: frame.revision, error: null })
      } catch (error) {
        console.error(
          '[osbplugin] settings sync failed:',
          error instanceof Error ? error.message : error,
        )
        send({ type: 'settings_applied', revision: frame.revision, error: 'apply_failed' })
      }
    }

    async function handleRequest(frame: {
      id: string
      method: string
      params: Record<string, unknown>
    }) {
      try {
        const result = await callOpenCode(ctx, frame.method, frame.params ?? {})
        const response = JSON.stringify({ type: 'response', id: frame.id, result })

        // An oversized frame would make the manager drop this socket.
        if (Buffer.byteLength(response) > MAX_RESPONSE_BYTES) {
          send({ type: 'response', id: frame.id, error: 'response_too_large' })
          return
        }

        if (socket?.readyState === WebSocket.OPEN) {
          socket.send(response)
        }
      } catch (error) {
        console.error(
          '[osbplugin] remote request failed:',
          error instanceof Error ? error.message : error,
        )
        send({ type: 'response', id: frame.id, error: 'request_failed' })
      }
    }

    function connect(enrollment: Enrollment): void {
      if (stopped) {
        return
      }

      setStatus({ state: 'connecting' })
      const current = new WebSocket(websocketUrl(enrollment.host), {
        headers: { Authorization: `Bearer ${enrollment.token}` },
        maxPayload: MAX_FRAME_BYTES,
        handshakeTimeout: 15_000,
      })
      socket = current

      current.on('open', () => {
        reconnectDelay = 1_000
        setStatus({ state: 'connected' })
      })

      current.on('message', (data, isBinary) => {
        if (isBinary) {
          return
        }

        let frame: Record<string, unknown>
        try {
          frame = JSON.parse(data.toString()) as Record<string, unknown>
        } catch {
          return
        }

        if (frame.type === 'settings') {
          void handleSettings(frame as unknown as ManagedSnapshot)
        } else if (
          frame.type === 'request' &&
          typeof frame.id === 'string' &&
          typeof frame.method === 'string'
        ) {
          void handleRequest(
            frame as { id: string; method: string; params: Record<string, unknown> },
          )
        }
      })

      current.on('unexpected-response', (_request, response) => {
        if (response.statusCode === 401) {
          setStatus({ state: 'unauthenticated', message: 'Authorization was revoked' })
          stopped = true
        }
      })

      current.on('close', () => {
        if (socket === current) {
          socket = null
        }
        if (!stopped) {
          setStatus({ state: 'connecting', message: 'Reconnecting' })
          scheduleReconnect(enrollment)
        }
      })

      current.on('error', () => undefined)
    }

    async function startAuthorization(managerHost: string): Promise<AuthorizationPrompt> {
      const device = await requestDeviceCode(managerHost, hostname(), location)
      const prompt = {
        verificationUri: device.verificationUri,
        userCode: device.userCode,
        expiresAt: device.expiresAt,
      }
      setStatus({ state: 'pending', ...prompt })

      void waitForToken(managerHost, device, authAbort.signal)
        .then(async (issued) => {
          const enrollment = {
            host: managerHost,
            location,
            clientId: issued.clientId,
            token: issued.accessToken,
          }
          await saveEnrollment(enrollment)
          stopped = false
          connect(enrollment)
        })
        .catch((error) => {
          if (!authAbort.signal.aborted) {
            setStatus({
              state: 'error',
              message: error instanceof Error ? error.message : 'Authorization failed',
            })
          }
        })

      return prompt
    }

    try {
      host = hostOption(ctx.options)
      if (host) {
        const enrollment = environmentEnrollment(location) ?? (await loadEnrollment(host, location))
        if (enrollment) {
          connect(enrollment)
        } else {
          setStatus({ state: 'unauthenticated' })
        }
      }
    } catch (error) {
      setStatus({
        state: 'error',
        message: error instanceof Error ? error.message : 'Invalid host',
      })
    }

    return async () => {
      stopped = true
      authAbort.abort()
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
      }
      socket?.close()
      await registration.dispose()
    }
  },
})
