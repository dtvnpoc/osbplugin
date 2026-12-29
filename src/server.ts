import { Plugin } from '@opencode/plugin'
import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { McpAccess } from './access.js'
import { Channel, COMPRESSION_HEADER, MAX_MESSAGE_BYTES, supportedCodecs } from './compression.js'
import { ConnectionLock, LOCK_REFRESH_MS } from './connection-lock.js'
import { enrollWithSetupCode, requestDeviceCode, retireClient, waitForToken } from './device-flow.js'
import {
  computerKey,
  computerLocation,
  environmentEnrollment,
  forgetComputerEnrollment,
  legacyEnrollments,
  loadComputerEnrollment,
  takeSetupCode,
  markMigrated,
  migrated,
  normalizeHost,
  pickLegacy,
  removeLegacy,
  saveComputerEnrollment,
  type Enrollment,
  type LegacyEnrollment,
} from './enrollment.js'
import { attachVoice } from './voice.js'
import { attachBrowserPreview } from './browser-attachment.js'
import { attachBrowserTunnel } from './browser-tunnel.js'
import { attachEventStream } from './event-stream.js'
import { attachPty } from './pty.js'
import { attachTunnel } from './tunnel.js'
import { callOpenCode, localGet, sessionLocation } from './opencode-api.js'
import { registerAutoApprove } from './auto-approve.js'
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
import { authOptedIn, ownServer, pullCredentials } from './sync-auth.js'
import { PLUGIN_VERSION } from './version.js'
import { NetworkCalls, registerNetworkTools } from './network.js'

export { PLUGIN_VERSION }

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
// A lost connection is retried quickly at first; the cap keeps a computer
// that was offline for a while from waiting a full minute after it is back.
const MAX_RECONNECT_MS = 15_000
/** The manager pings every 15 s; this long without anything means the link is dead. */
const SILENCE_MS = 50_000

type Context = Plugin.Context

/** A short, single-line reason from a failed request. */
function errorText(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error && 'message' in error
        ? String((error as { message: unknown }).message)
        : String(error)
  return raw.replace(/\s+/g, ' ').trim().slice(0, 300) || 'Unknown error'
}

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

type Instance = {
  ctx: Context
  mcpTransform: { dispose(): Promise<void> } | null
  emit: () => void
}

/**
 * The one connection from this computer to a manager.
 *
 * OpenCode loads the plugin once per location (project folder) in the same
 * process, and several OpenCode processes can share one data folder. All of
 * them are the same computer to the manager: one enrollment, one client, one
 * control socket. Instances in this process register here; the process that
 * holds the connection lock connects, the others stand by.
 */
class Computer {
  readonly instances = new Set<Instance>()
  private status: ConnectionStatus = { state: 'unconfigured' }
  private socket: Channel | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private lockTimer: NodeJS.Timeout | null = null
  private reconnectDelay = 1_000
  private authorization: Promise<AuthorizationPrompt> | null = null
  private enrollment: Enrollment | null = null
  private started = false
  private first: Promise<void> = Promise.resolve()
  private ticking: Promise<void> | null = null
  private stopped = false
  private revoked = false
  private authAbort = new AbortController()
  private readonly lock: ConnectionLock
  private readonly location = computerLocation()
  private readonly sandbox: Enrollment | null
  readonly syncEnabled: boolean
  mcpAccess: McpAccess | null = null
  // Live status and on-demand events; one set per control connection.
  private live: { abort: AbortController; feed: StatusFeed; events: EventsSocket } | null = null

  constructor(
    readonly host: string,
    syncEnabled: boolean,
  ) {
    this.syncEnabled = syncEnabled
    this.lock = ConnectionLock.for(computerKey(host))
    const sandbox = environmentEnrollment()
    this.sandbox = sandbox?.host === host ? sandbox : null
  }

  /**
   * The context used for requests that are not about one location: the
   * computer's own folder when it is loaded, else the oldest location.
   */
  get ctx(): Context {
    let first: Context | undefined
    for (const { ctx } of this.instances) {
      if (ctx.location.directory === this.location) return ctx
      first ??= ctx
    }
    if (!first) throw new Error('No OpenCode location is loaded')
    return first
  }

  get state(): ConnectionStatus {
    return { ...this.status, host: this.host }
  }

  private setStatus(next: ConnectionStatus): void {
    if (JSON.stringify(next) === JSON.stringify(this.status)) return
    this.status = next
    for (const instance of this.instances) instance.emit()
  }

  /** Reloads a domain in every loaded location, since each one has its own registry. */
  async reloadAll(pick: (ctx: Context) => Array<{ reload(): Promise<void> }>): Promise<void> {
    await Promise.allSettled(
      [...this.instances].flatMap((instance) => pick(instance.ctx).map((d) => d.reload())),
    )
  }

  /** Resolves once the first lock check finished, so the status is settled. */
  start(): Promise<void> {
    if (!this.started) {
      this.started = true
      this.first = this.tick()
      this.lockTimer = setInterval(() => void this.tick(), LOCK_REFRESH_MS)
      this.lockTimer.unref?.()
    }
    return this.first
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.authAbort.abort()
    if (this.lockTimer) clearInterval(this.lockTimer)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.lockTimer = this.reconnectTimer = null
    this.disconnect()
    await this.lock.release().catch(() => undefined)
    // A copy that started meanwhile (location reload, plugin update) takes
    // over now instead of on its next lock check.
    for (const other of computers().values())
      if (other !== this && other.host === this.host) void other.tick()
  }

  /** Takes or keeps the connection lock; standby processes poll shared state. */
  private tick(): Promise<void> {
    this.ticking ??= this.check().finally(() => {
      this.ticking = null
    })
    return this.ticking
  }

  private async check(): Promise<void> {
    if (this.stopped) return
    try {
      // A sandbox has its own token and no other OpenCode process.
      const owned = this.sandbox ? true : await this.lock.acquire()
      // Stopped while acquiring: give the lock back, or the copy that replaces
      // this one would wait for it to go stale.
      if (this.stopped) return void (await this.lock.release().catch(() => undefined))
      if (!owned) {
        if (this.socket || this.enrollment) this.disconnect()
        this.enrollment = null
        // Authorizing from here saves the enrollment the connected process picks up.
        const saved = await loadComputerEnrollment(this.host).catch(() => null)
        if (this.status.state !== 'pending')
          this.setStatus(saved ? { state: 'standby' } : { state: 'unauthenticated' })
        if (this.mcpAccess && (await this.mcpAccess.poll()))
          await this.reloadAll((ctx) => [ctx.mcp])
        return
      }
      if (!this.enrollment) await this.resume()
    } catch {
      // Try again on the next tick.
    }
  }

  /** Connects with the saved enrollment, migrating per-location ones from older plugins. */
  private async resume(): Promise<void> {
    // A revoked sandbox token stays revoked until the sandbox is recreated.
    if (this.sandbox && this.revoked) return
    const enrollment = this.sandbox ?? (await this.loadOrMigrate())
    if (this.stopped || this.enrollment) return
    if (!enrollment) {
      if (this.status.state !== 'pending') this.setStatus({ state: 'unauthenticated' })
      return
    }
    this.enrollment = enrollment
    this.connect(enrollment)
  }

  private async loadOrMigrate(): Promise<Enrollment | null> {
    const saved = await loadComputerEnrollment(this.host)
    const legacy = await legacyEnrollments(this.host)
    if (saved) {
      if (legacy.length) void this.retire(legacy, saved)
      return saved
    }
    // Installed with `--code`: the admin made the code, so no approval step.
    const code = await takeSetupCode(this.host)
    if (code) {
      const issued = await enrollWithSetupCode(this.host, hostname(), this.location, code).catch(() => null)
      if (issued) {
        const enrollment = {
          host: this.host,
          location: this.location,
          clientId: issued.clientId,
          token: issued.accessToken,
        }
        await saveComputerEnrollment(enrollment)
        await markMigrated(this.host)
        if (legacy.length) void this.retire(legacy, enrollment)
        return enrollment
      }
    }
    if (await migrated(this.host)) return null
    const keep = pickLegacy(legacy)
    if (!keep) return null
    const enrollment = {
      host: keep.host,
      location: keep.location,
      clientId: keep.clientId,
      token: keep.token,
    }
    await saveComputerEnrollment(enrollment)
    await markMigrated(this.host)
    void this.retire(legacy, enrollment)
    return enrollment
  }

  /**
   * Removes the manager clients of per-location enrollments this computer
   * replaced, then their files. Unreachable ones are tried again next start.
   */
  private async retire(legacy: LegacyEnrollment[], kept: Enrollment): Promise<void> {
    const done: LegacyEnrollment[] = []
    for (const old of legacy) {
      if (old.token === kept.token || old.clientId === kept.clientId) done.push(old)
      else if (await retireClient(this.host, old.token)) done.push(old)
    }
    await removeLegacy(done).catch(() => undefined)
  }

  private disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    const socket = this.socket
    this.socket = null
    this.stopLive()
    socket?.socket.close()
  }

  private stopLive(): void {
    this.network.closed()
    this.live?.abort.abort()
    this.live?.feed.stop()
    this.live?.events.close()
    this.live = null
  }

  private startLive(enrollment: Enrollment, current: Channel): void {
    this.stopLive()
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
        if (this.socket === current && !abort.signal.aborted) current.send({ type: 'catalog' })
      }, CATALOG_DEBOUNCE_MS)
    }
    // Changes made while the stream was closed were missed; report one on every (re)open.
    void followLocal(CATALOG_TYPES, catalogChanged, abort.signal, catalogChanged)
    const feed = new StatusFeed(
      (frame) => {
        if (this.socket === current) current.send(frame)
      },
      undefined,
      (id) =>
        this.ctx.session.get({ sessionID: id }).then((session) => session.parentID ?? undefined),
    )
    const events = new EventsSocket(
      websocketUrl(enrollment.host, '/ws/client/events'),
      () => ({ Authorization: `Bearer ${enrollment.token}`, 'x-osb-plugin': PLUGIN_VERSION }),
      (session) => sessionLocation(this.ctx, session),
    )
    this.live = { abort, feed, events }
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

  private scheduleReconnect(enrollment: Enrollment): void {
    if (this.stopped || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(
      () => {
        this.reconnectTimer = null
        if (this.enrollment === enrollment) this.connect(enrollment)
        // Jitter: after a manager restart, computers don't all knock at once.
      },
      this.reconnectDelay * (0.75 + Math.random() * 0.5),
    )
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_MS)
  }

  private send(value: unknown): void {
    this.socket?.send(value)
  }

  /** Agent network calls (network.ts), relayed by the manager over this socket. */
  readonly network = new NetworkCalls((frame) => {
    if (!this.socket) return false
    this.socket.send(frame)
    return true
  })

  get connected(): boolean {
    return this.socket !== null
  }

  /** Reports synced runtime MCP servers as part of the main config they came from. */
  private runtimeView = (path: string, data: Buffer): Buffer => {
    return this.mcpAccess && process.env.OSB_SHARED_CONFIG !== '1'
      ? withRuntimeMcp(path, data, this.mcpAccess.servers())
      : data
  }

  private async handleSettings(
    frame: ManagedSnapshot,
    enrollment: Enrollment,
    current: Channel,
    syncAuth: boolean,
  ): Promise<void> {
    if (!this.syncEnabled) return
    try {
      const access = this.mcpAccess
      // Older managers send no MCP rules; keep the saved ones then.
      if (access && 'mcp' in frame && (await access.save(frame.mcp)))
        await this.reloadAll((ctx) => [ctx.mcp])
      const result = await applyManagedSettings(this.ctx, syncRoot(), frame, enrollment, syncAuth, {
        // A sandbox reads the shared config directly; nothing there is written locally.
        mcp:
          access && process.env.OSB_SHARED_CONFIG !== '1'
            ? (servers) => access.setServers(servers)
            : undefined,
        view: this.runtimeView,
        reload: (domains) => this.reloadAll(domains),
      })
      if (this.socket === current)
        this.send({ type: 'settings_applied', revision: frame.revision, ...result })
    } catch {
      if (this.socket === current)
        this.send({
          type: 'settings_applied',
          revision: frame.revision,
          error: 'apply_failed',
          conflicts: [],
        })
    }
  }

  private async handleRequest(
    frame: { id: string; method: string; params: Record<string, unknown> },
    current: Channel,
    syncAuth: boolean,
    enrollment: Enrollment,
  ) {
    try {
      const params = frame.params ?? {}
      if (frame.method.startsWith('sync.')) {
        if (!this.syncEnabled || (frame.method === 'sync.credentials' && !syncAuth)) {
          if (this.socket === current)
            this.send({ type: 'response', id: frame.id, error: 'sync_disabled' })
          return
        }
      }
      const result =
        frame.method === 'sync.scan'
          ? await scan(configRoot(), params.patterns, this.runtimeView)
          : frame.method === 'sync.read'
            ? await readPaths(configRoot(), params.paths, this.runtimeView)
            : frame.method === 'sync.credentials'
              ? await pullCredentials(
                  this.ctx,
                  await credentialRecords(syncRoot(), enrollment.host),
                )
              : frame.method === 'config.reload'
                ? await this.reloadAll((ctx) => [
                    ctx.agent,
                    ctx.command,
                    ctx.skill,
                    ctx.mcp,
                    ctx.provider,
                    ctx.model,
                  ]).then(() => ({}))
                : await callOpenCode(this.ctx, frame.method, params)
      const response = JSON.stringify({ type: 'response', id: frame.id, result })

      // The limit applies before compression; the manager drops this socket
      // on an oversized message.
      if (this.socket !== current) return
      if (Buffer.byteLength(response) > MAX_RESPONSE_BYTES) {
        this.send({ type: 'response', id: frame.id, error: 'response_too_large' })
        return
      }
      current.sendText(response)
    } catch (error) {
      if (this.socket === current)
        this.send({
          type: 'response',
          id: frame.id,
          error: frame.method === 'sync.credentials' ? 'credentials_unavailable' : 'request_failed',
          // What went wrong, for the manager to show (never secrets: these
          // are OpenCode and validation errors).
          ...(frame.method === 'sync.credentials' ? {} : { message: errorText(error) }),
        })
    }
  }

  private async connect(enrollment: Enrollment): Promise<void> {
    const syncAuth = await authOptedIn(enrollment.host, this.syncEnabled)
    if (this.stopped || this.enrollment !== enrollment) return
    this.setStatus({ state: 'connecting' })
    const codecs = supportedCodecs()
    const ws = new WebSocket(websocketUrl(enrollment.host), {
      headers: {
        Authorization: `Bearer ${enrollment.token}`,
        'x-osb-plugin': PLUGIN_VERSION,
        'x-osb-events': '1',
        'x-osb-tunnel': '1',
        [COMPRESSION_HEADER]: codecs.join(', '),
        ...(this.syncEnabled ? { 'x-osb-sync': '1', 'x-osb-access': '1' } : {}),
        ...(syncAuth ? { 'x-osb-sync-auth': '1' } : {}),
      },
      maxPayload: MAX_MESSAGE_BYTES,
      handshakeTimeout: 15_000,
    })
    const current = new Channel(ws, codecs)
    this.socket = current

    // The manager pings every 15 s. A connection that went quiet (a proxy or
    // NAT dropped it without a FIN) would otherwise look open for minutes,
    // with the computer offline in the manager and nothing reconnecting.
    let seen = Date.now()
    const silence = setInterval(() => {
      if (Date.now() - seen > SILENCE_MS) ws.terminate()
    }, 10_000)
    silence.unref?.()
    ws.on('ping', () => (seen = Date.now()))
    ws.on('pong', () => (seen = Date.now()))

    ws.on('upgrade', (response) => current.accept(response.headers[COMPRESSION_HEADER]))

    ws.on('open', () => {
      if (this.socket !== current || this.stopped) return
      seen = Date.now()
      this.reconnectDelay = 1_000
      this.setStatus({ state: 'connected' })
      this.startLive(enrollment, current)
    })

    ws.on('message', (data, isBinary) => {
      seen = Date.now()
      current.receive(data, isBinary, handleFrame)
    })

    const handleFrame = (value: unknown): void => {
      const live = this.live
      if (this.socket !== current || this.stopped) return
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
      } else if ((frame.type === 'session-log.open' || frame.type === 'raw-events.open') && live) {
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
          (sessionID) => sessionLocation(this.ctx, sessionID),
        )
      } else if (frame.type === 'browser-attachment.open' && live) {
        if (typeof frame.sessionID === 'string' && /^ses[\w-]{1,200}$/.test(frame.sessionID)) {
          void sessionLocation(this.ctx, frame.sessionID)
            .then((directory) => {
              attachBrowserPreview(
                websocketUrl(enrollment.host, '/ws/client/browser-attachment'),
                enrollment.token,
                { ...frame, directory },
                live.abort.signal,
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
      } else if (frame.type === 'tunnel.open' && live) {
        attachTunnel(
          websocketUrl(enrollment.host, '/ws/client/tunnel'),
          enrollment.token,
          frame,
          live.abort.signal,
        )
      } else if (frame.type === 'network.reply') {
        this.network.reply(frame)
      } else if (frame.type === 'settings') {
        void this.handleSettings(frame as unknown as ManagedSnapshot, enrollment, current, syncAuth)
      } else if (
        frame.type === 'request' &&
        typeof frame.id === 'string' &&
        typeof frame.method === 'string'
      ) {
        void this.handleRequest(
          frame as { id: string; method: string; params: Record<string, unknown> },
          current,
          syncAuth,
          enrollment,
        )
      }
    }

    ws.on('unexpected-response', (_request, response) => {
      response.resume()
      if (response.statusCode === 401 && this.socket === current) {
        // Revoked: forget the token so the next authorization starts fresh.
        this.socket = null
        this.enrollment = null
        this.stopLive()
        this.revoked = true
        if (!this.sandbox) void forgetComputerEnrollment(this.host, enrollment.token)
        this.setStatus({ state: 'unauthenticated', message: 'Authorization was revoked' })
      }
      ws.terminate()
    })

    ws.on('close', () => {
      clearInterval(silence)
      if (this.socket === current) {
        this.socket = null
        this.stopLive()
        if (!this.stopped && this.enrollment === enrollment) {
          this.setStatus({ state: 'connecting', message: 'Reconnecting' })
          this.scheduleReconnect(enrollment)
        }
      }
    })

    ws.on('error', () => undefined)
  }

  authorize(): Promise<AuthorizationPrompt> {
    this.authorization ??= this.startAuthorization().finally(() => {
      this.authorization = null
    })
    return this.authorization
  }

  private async startAuthorization(): Promise<AuthorizationPrompt> {
    const device = await requestDeviceCode(this.host, hostname(), this.location)
    const prompt = {
      verificationUri: device.verificationUri,
      userCode: device.userCode,
      expiresAt: device.expiresAt,
    }
    this.setStatus({ state: 'pending', ...prompt })

    void waitForToken(this.host, device, this.authAbort.signal)
      .then(async (issued) => {
        const enrollment = {
          host: this.host,
          location: this.location,
          clientId: issued.clientId,
          token: issued.accessToken,
        }
        await saveComputerEnrollment(enrollment)
        await markMigrated(this.host)
        // Whichever process holds the lock connects with the saved enrollment.
        this.disconnect()
        this.enrollment = null
        this.setStatus({ state: 'connecting' })
        await this.tick()
      })
      .catch((error) => {
        if (!this.authAbort.signal.aborted) {
          this.setStatus({
            state: 'error',
            message: error instanceof Error ? error.message : 'Authorization failed',
          })
        }
      })

    return prompt
  }
}

const COMPUTERS = Symbol.for('osbplugin.computers')
type Registry = Map<string, Computer>

function computers(): Registry {
  const scope = globalThis as unknown as Record<symbol, Registry | undefined>
  return (scope[COMPUTERS] ??= new Map())
}

/** How long after the last location unloads before loading it again. */
export const REVIVE_MS = 1_500

/**
 * The last location using this plugin unloaded (`/api/location/reload`, a
 * config change). OpenCode loads locations on demand, so without a local
 * request nothing would load the plugin again and the computer would stay
 * offline for the manager. If no copy took over meanwhile, ask the local
 * server for that location, which loads it and this plugin with it. At
 * process exit the request just fails.
 */
function revive(host: string, directory: string): void {
  const timer = setTimeout(async () => {
    if ([...computers().values()].some((c) => c.host === host)) return
    try {
      const { origin, password } = await ownServer()
      const response = await fetch(
        `${origin}/api/location?location%5Bdirectory%5D=${encodeURIComponent(directory)}`,
        {
          headers: {
            Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
          },
          signal: AbortSignal.timeout(15_000),
        },
      )
      await response.body?.cancel()
    } catch {
      // The server is shutting down, or has no reachable endpoint.
    }
  }, REVIVE_MS)
  timer.unref?.()
}

export default Plugin.define({
  id: 'osbplugin',
  async setup(ctx) {
    const syncEnabled = ctx.options.sync === true || process.env.OSB_SYNC_CONFIG === '1'
    let host: string | null = null
    let error: string | null = null
    try {
      host = hostOption(ctx.options)
    } catch (e) {
      error = e instanceof Error ? e.message : 'Invalid host'
    }

    // Keyed by version too: after an in-place plugin update the old copy keeps
    // the lock until its locations unload, then the new one takes over.
    const key = host && `${PLUGIN_VERSION}\n${host}`
    let computer: Computer | null = null
    if (host && key) {
      const registry = computers()
      computer = registry.get(key) ?? null
      if (!computer) {
        computer = new Computer(host, syncEnabled)
        registry.set(key, computer)
      }
    }

    // Server-side auto-approve works with or without a manager connection.
    const autoApprove = await registerAutoApprove(ctx).catch(() => null)

    let emit: () => void = () => undefined
    const instance: Instance = { ctx, mcpTransform: null, emit: () => emit() }

    let networkTools: { dispose(): Promise<void> } | null = null
    const registration = await ctx.rpc.register(ManagerConnection, {
      status: async () =>
        computer
          ? computer.state
          : error
            ? { state: 'error' as const, message: error }
            : { state: 'unconfigured' as const },
      authorize: async (_input, context) => {
        if (!computer) {
          return context.error('unavailable', 'Manager host is not configured', {
            reason: 'Run npx osbplugin install --host https://your-manager',
          })
        }
        return computer.authorize()
      },
    })
    emit = () => void registration.events.emit('changed', {}).catch(() => undefined)

    if (computer) {
      if (computer.syncEnabled && !computer.mcpAccess) {
        // Apply saved MCP rules before OpenCode starts any server.
        computer.mcpAccess = new McpAccess(
          digest(`${computer.host}\n${configRoot()}`),
          configRoot(),
        )
        await computer.mcpAccess.load()
      }
      if (computer.mcpAccess) instance.mcpTransform = await computer.mcpAccess.register(ctx)
      const linked = computer
      networkTools = await registerNetworkTools(ctx, () =>
        linked.connected ? linked.network.call : null,
      ).catch(() => null)
      computer.instances.add(instance)
      await computer.start()
    }

    return async () => {
      if (computer) {
        computer.instances.delete(instance)
        if (!computer.instances.size) {
          if (key && computers().get(key) === computer) computers().delete(key)
          await computer.stop()
          revive(computer.host, ctx.location.directory)
        }
      }
      await instance.mcpTransform?.dispose()
      await networkTools?.dispose()
      await autoApprove?.dispose()
      await registration.dispose()
    }
  },
})
