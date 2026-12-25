import { Plugin } from '@opencode/plugin'
import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { McpAccess } from './access.js'
import { Channel, COMPRESSION_HEADER, MAX_MESSAGE_BYTES, supportedCodecs } from './compression.js'
import { requestDeviceCode, waitForToken } from './device-flow.js'
import {
  environmentEnrollment,
  loadEnrollment,
  normalizeHost,
  saveEnrollment,
  type Enrollment,
} from './enrollment.js'
import { attachVoice } from './voice.js'
import { attachBrowserPreview } from './browser-attachment.js'
import { attachBrowserTunnel } from './browser-tunnel.js'
import { attachEventStream } from './event-stream.js'
import { attachPty } from './pty.js'
import { callOpenCode, localGet, sessionLocation } from './opencode-api.js'
import { EventsSocket, StatusFeed, STATUS_TYPES, followLocal, loadSnapshot } from './events.js'
import { ManagerConnection, type AuthorizationPrompt, type ConnectionStatus } from './rpc.js'
import {
  applyManagedSettings,
  scan,
  readPaths,
  credentialRecords,
  digest,
  withRuntimeMcp,
  type ManagedSnapshot,
} from './settings.js'
import { authOptedIn, pullCredentials } from './sync-auth.js'

export const PLUGIN_VERSION = '0.2.110'

const MAX_RESPONSE_BYTES = MAX_MESSAGE_BYTES - 64 * 1024
/**
 * OpenCode events after which agents, models, plugins or MCP servers may
 * differ. OpenCode 2.6.7 rejects the whole stream if one type is unknown, so
 * only list types its /api/event accepts.
 */
export const CATALOG_TYPES = [
  'plugin.updated',
  'provider.updated',
  'model.updated',
  'models-dev.refreshed',
  'agent.updated',
  'command.updated',
  'skill.updated',
  'integration.updated',
  'credential.updated',
  'credential.switched',
  'mcp.status.changed',
  'config.updated',
]
const CATALOG_DEBOUNCE_MS = 1_500
const MAX_RECONNECT_MS = 60_000

function configRoot(): string {
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'opencode')
}

/**
 * Where synced files are written. A sandbox reads its config from the
 * manager's read-only mount and is only sent skills limited to some
 * computers; OpenCode also loads skills from `~/.agents/skills`.
 */
function syncRoot(): string {
  return process.env.OSB_SHARED_CONFIG === '1' ? join(homedir(), '.agents') : configRoot()
}

function hostOption(options: Record<string, unknown>): string | null {
  const configured = typeof options.host === 'string' ? options.host : process.env.OSB_MANAGER_URL
  return configured ? normalizeHost(configured) : null
}

function websocketUrl(host: string, path = '/ws/client'): string {
  const url = new URL(path, host)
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
    let socket: Channel | null = null
    let reconnectTimer: NodeJS.Timeout | null = null
    let reconnectDelay = 1_000
    let authorization: Promise<AuthorizationPrompt> | null = null
    let stopped = false
    const authAbort = new AbortController()
    let mcpAccess: McpAccess | null = null
    let mcpTransform: { dispose(): Promise<void> } | null = null
    // Live status and on-demand events; one set per control connection.
    let live: { abort: AbortController; feed: StatusFeed; events: EventsSocket } | null = null

    function stopLive(): void {
      live?.abort.abort()
      live?.feed.stop()
      live?.events.close()
      live = null
    }

    function startLive(enrollment: Enrollment, current: Channel): void {
      stopLive()
      const abort = new AbortController()
      // OpenCode installs npm plugins and loads their providers and MCP servers
      // after startup; tell the manager when the catalog changes so viewers
      // refetch it instead of keeping the first, incomplete one.
      let catalogTimer: NodeJS.Timeout | null = null
      abort.signal.addEventListener('abort', () => catalogTimer && clearTimeout(catalogTimer))
      const catalogChanged = () => {
        if (catalogTimer) return
        catalogTimer = setTimeout(() => {
          catalogTimer = null
          if (socket === current && !abort.signal.aborted) current.send({ type: 'catalog' })
        }, CATALOG_DEBOUNCE_MS)
      }
      // Changes made while the stream was closed were missed; report one on every (re)open.
      void followLocal(CATALOG_TYPES, catalogChanged, abort.signal, catalogChanged)
      const feed = new StatusFeed((frame) => {
        if (socket === current) current.send(frame)
      })
      const events = new EventsSocket(
        websocketUrl(enrollment.host, '/ws/client/events'),
        () => ({ Authorization: `Bearer ${enrollment.token}`, 'x-osb-plugin': PLUGIN_VERSION }),
        (session) => sessionLocation(ctx, session),
      )
      live = { abort, feed, events }
      void followLocal(
        STATUS_TYPES,
        (event) => feed.apply(event),
        abort.signal,
        () => {
          // Resync after every (re)connect; events in between were lost.
          void loadSnapshot(localGet)
            .then((snapshot) => {
              if (!abort.signal.aborted) feed.reset(snapshot)
            })
            .catch(() => undefined)
        },
      )
    }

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
      socket?.send(value)
    }

    /** Reports synced runtime MCP servers as part of the main config they came from. */
    function runtimeView(path: string, data: Buffer): Buffer {
      return mcpAccess && process.env.OSB_SHARED_CONFIG !== '1'
        ? withRuntimeMcp(path, data, mcpAccess.servers())
        : data
    }

    async function handleSettings(
      frame: ManagedSnapshot,
      enrollment: Enrollment,
      current: Channel,
      syncAuth: boolean,
    ): Promise<void> {
      if (!syncEnabled) return
      try {
        // Older managers send no MCP rules; keep the saved ones then.
        if (mcpAccess && 'mcp' in frame) await mcpAccess.update(ctx, frame.mcp)
        const access = mcpAccess
        const result = await applyManagedSettings(ctx, syncRoot(), frame, enrollment, syncAuth, {
          // A sandbox reads the shared config directly; nothing there is written locally.
          mcp:
            access && process.env.OSB_SHARED_CONFIG !== '1'
              ? (servers) => access.setServers(servers)
              : undefined,
          view: runtimeView,
        })
        // Another project instance may have saved new servers while this file was unchanged.
        if (access && (await access.refresh())) await ctx.mcp.reload()
        if (socket === current)
          send({ type: 'settings_applied', revision: frame.revision, ...result })
      } catch {
        if (socket === current)
          send({
            type: 'settings_applied',
            revision: frame.revision,
            error: 'apply_failed',
            conflicts: [],
          })
      }
    }

    async function handleRequest(
      frame: {
        id: string
        method: string
        params: Record<string, unknown>
      },
      current: Channel,
      syncAuth: boolean,
      enrollment: Enrollment,
    ) {
      try {
        const params = frame.params ?? {}
        if (frame.method.startsWith('sync.')) {
          if (!syncEnabled || (frame.method === 'sync.credentials' && !syncAuth)) {
            if (socket === current) send({ type: 'response', id: frame.id, error: 'sync_disabled' })
            return
          }
        }
        const result =
          frame.method === 'sync.scan'
            ? await scan(configRoot(), params.patterns, runtimeView)
            : frame.method === 'sync.read'
              ? await readPaths(configRoot(), params.paths, runtimeView)
              : frame.method === 'sync.credentials'
                ? await pullCredentials(ctx, await credentialRecords(syncRoot(), enrollment.host))
                : await callOpenCode(ctx, frame.method, params)
        const response = JSON.stringify({ type: 'response', id: frame.id, result })

        // The limit applies before compression; the manager drops this socket
        // on an oversized message.
        if (socket !== current) return
        if (Buffer.byteLength(response) > MAX_RESPONSE_BYTES) {
          send({ type: 'response', id: frame.id, error: 'response_too_large' })
          return
        }
        current.sendText(response)
      } catch (error) {
        if (socket === current)
          send({
            type: 'response',
            id: frame.id,
            error:
              frame.method === 'sync.credentials' ? 'credentials_unavailable' : 'request_failed',
          })
      }
    }

    async function connect(enrollment: Enrollment): Promise<void> {
      const syncAuth = await authOptedIn(enrollment.host, syncEnabled)
      if (stopped) return
      setStatus({ state: 'connecting' })
      const codecs = supportedCodecs()
      const ws = new WebSocket(websocketUrl(enrollment.host), {
        headers: {
          Authorization: `Bearer ${enrollment.token}`,
          'x-osb-plugin': PLUGIN_VERSION,
          'x-osb-events': '1',
          [COMPRESSION_HEADER]: codecs.join(', '),
          ...(syncEnabled ? { 'x-osb-sync': '1', 'x-osb-access': '1' } : {}),
          ...(syncAuth ? { 'x-osb-sync-auth': '1' } : {}),
        },
        maxPayload: MAX_MESSAGE_BYTES,
        handshakeTimeout: 15_000,
      })
      const current = new Channel(ws, codecs)
      socket = current

      ws.on('upgrade', (response) => current.accept(response.headers[COMPRESSION_HEADER]))

      ws.on('open', () => {
        if (socket !== current || stopped) return
        reconnectDelay = 1_000
        setStatus({ state: 'connected' })
        startLive(enrollment, current)
      })

      ws.on('message', (data, isBinary) => current.receive(data, isBinary, handleFrame))

      function handleFrame(value: unknown): void {
        if (socket !== current || stopped) return
        if (!value || typeof value !== 'object') return
        const frame = value as Record<string, unknown>
        if (frame.type === 'watch' && Array.isArray(frame.sessions)) {
          const sessions = frame.sessions.filter((s): s is string => typeof s === 'string')
          const ticket = typeof frame.ticket === 'string' ? frame.ticket : undefined
          void live?.events.watch(sessions, ticket).catch(() => undefined)
        } else if ((frame.type === 'pty.open' || frame.type === 'persistent-pty.open') && live) {
          attachPty(
            websocketUrl(
              enrollment.host,
              frame.type === 'persistent-pty.open' ? '/ws/client/persistent-pty' : '/ws/client/pty',
            ),
            enrollment.token,
            frame,
            live.abort.signal,
          )
        } else if (
          (frame.type === 'session-log.open' || frame.type === 'raw-events.open') &&
          live
        ) {
          attachEventStream(
            websocketUrl(
              enrollment.host,
              frame.type === 'raw-events.open' ? '/ws/client/raw-events' : '/ws/client/session-log',
            ),
            enrollment.token,
            frame,
            live.abort.signal,
          )
        } else if (frame.type === 'voice.open' && live) {
          attachVoice(
            websocketUrl(enrollment.host, '/ws/client/voice'),
            enrollment.token,
            frame,
            live.abort.signal,
            (sessionID) => sessionLocation(ctx, sessionID),
          )
        } else if (frame.type === 'browser-attachment.open' && live) {
          const currentLive = live
          if (typeof frame.sessionID === 'string' && /^ses[\w-]{1,200}$/.test(frame.sessionID)) {
            void sessionLocation(ctx, frame.sessionID)
              .then((directory) => {
                attachBrowserPreview(
                  websocketUrl(enrollment.host, '/ws/client/browser-attachment'),
                  enrollment.token,
                  {
                    ...frame,
                    directory,
                  },
                  currentLive.abort.signal,
                )
              })
              .catch(() => undefined)
          }
        } else if (frame.type === 'browser-tunnel.open' && live) {
          attachBrowserTunnel(
            websocketUrl(enrollment.host, '/ws/client/browser-tunnel'),
            enrollment.token,
            frame,
            live.abort.signal,
          )
        } else if (frame.type === 'settings') {
          void handleSettings(frame as unknown as ManagedSnapshot, enrollment, current, syncAuth)
        } else if (
          frame.type === 'request' &&
          typeof frame.id === 'string' &&
          typeof frame.method === 'string'
        ) {
          void handleRequest(
            frame as { id: string; method: string; params: Record<string, unknown> },
            current,
            syncAuth,
            enrollment,
          )
        }
      }

      ws.on('unexpected-response', (_request, response) => {
        if (response.statusCode === 401) {
          setStatus({ state: 'unauthenticated', message: 'Authorization was revoked' })
          stopped = true
        }
      })

      ws.on('close', () => {
        if (socket === current) {
          socket = null
          stopLive()
        }
        if (!stopped) {
          setStatus({ state: 'connecting', message: 'Reconnecting' })
          scheduleReconnect(enrollment)
        }
      })

      ws.on('error', () => undefined)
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
      if (host && syncEnabled) {
        // Apply saved MCP rules before OpenCode starts any server.
        mcpAccess = new McpAccess(digest(`${host}\n${configRoot()}`), configRoot())
        await mcpAccess.load()
        mcpTransform = await mcpAccess.register(ctx)
      }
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
      stopLive()
      socket?.socket.close()
      await mcpTransform?.dispose()
      await registration.dispose()
    }
  },
})
