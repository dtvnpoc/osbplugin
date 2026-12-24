import { randomUUID } from 'node:crypto'
import { Agent, request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { StreamMux } from '@opencode/plugin-browser/experimental/stream'
import WebSocket from 'ws'
import {
  browserTabs,
  clipPreviewText,
  describePreview,
  MAX_PREVIEW_TEXT,
  PREVIEW_TRUNCATION_NOTICE,
  type PreviewPage,
  type PreviewRequest,
} from './browser-tabs.js'
import { followBrowserControl, type Shown } from './browser-control.js'
import {
  folderOf,
  isHtmlPath,
  linkable,
  readWorkspaceFile,
  workspacePath,
  workspaceURL,
} from './browser-workspace.js'
import { ownServer } from './sync-auth.js'

const MAX_PREVIEW = 16 * 1024
const active = new Set<string>()

type Binding = { sessionID: string; connectionID: string }

/** Read-only chat preview. OpenCode owns the attachment, ticket and egress policy. */
export function attachBrowserPreview(
  relayURL: string,
  bearer: string,
  frame: Record<string, unknown>,
  signal: AbortSignal,
) {
  const { ticket, sessionID, directory } = frame
  if (
    signal.aborted ||
    typeof ticket !== 'string' ||
    !/^[a-f\d]{64}$/i.test(ticket) ||
    typeof sessionID !== 'string' ||
    !/^ses[\w-]{1,200}$/.test(sessionID) ||
    typeof directory !== 'string' ||
    !directory ||
    directory.length > 4096 ||
    /[\x00-\x1f]/.test(directory)
  )
    return
  // Narrowed copies for the function declarations below, which TypeScript checks as hoisted.
  const session: string = sessionID
  const workspace: string = directory

  const relay = new WebSocket(relayURL, {
    headers: { Authorization: `Bearer ${bearer}`, 'x-osb-ticket': ticket },
    handshakeTimeout: 8_000,
    maxPayload: 8192,
  })
  const lifetime = new AbortController()
  let native: WebSocket | undefined
  let mux: StreamMux.ClientMux | undefined
  let owns = false
  let loading: { tabID?: string; controller: AbortController } | undefined
  let syncing: Promise<boolean> | undefined
  let publishInventory: ((signal?: AbortSignal) => Promise<void>) | undefined
  const tabs = browserTabs()
  const stop = () => relay.terminate()
  signal.addEventListener('abort', stop, { once: true })
  relay.on('error', () => undefined)
  relay.once('close', () => {
    lifetime.abort()
    signal.removeEventListener('abort', stop)
    if (mux) mux.close()
    else if (native?.readyState === WebSocket.CONNECTING) native.terminate()
    else native?.close()
    if (owns) active.delete(sessionID)
  })
  function send(value: unknown) {
    if (relay.readyState !== WebSocket.OPEN) return
    if (relay.bufferedAmount > 256 * 1024) {
      relay.terminate()
      return
    }
    relay.send(JSON.stringify(value))
  }
  function fail(message: string) {
    if (relay.readyState !== WebSocket.OPEN) return
    relay.send(JSON.stringify({ type: 'error', message }), () => relay.close(1000))
  }
  relay.once('open', () => {
    void start(sessionID, directory).catch(() =>
      fail('Could not attach to OpenCode. Check that the native browser tunnel is enabled.'),
    )
  })
  async function updateTabs(publish: () => Promise<void>) {
    // Serialize state publication, but allow closing a tab while HTTP work is pending.
    const pending = (async () => {
      try {
        await publish()
        send(tabs.frame())
        return true
      } catch {
        if (!lifetime.signal.aborted) fail('Could not sync preview tabs with OpenCode.')
        return false
      }
    })()
    syncing = pending
    try {
      return await pending
    } finally {
      syncing = undefined
    }
  }
  function abortPreview(id: string) {
    if (loading?.tabID !== id) return
    // Invalidate ownership before aborting so late data cannot replace the completed preview.
    const { controller } = loading
    loading = undefined
    controller.abort()
  }
  function stopTab(id: string) {
    if (!lifetime.signal.aborted) abortPreview(id)
  }
  async function changeTab(action: 'tabs.focus' | 'tabs.close', id: string, deadline: AbortSignal) {
    const publish = publishInventory
    if (!publish || syncing || deadline.aborted || lifetime.signal.aborted || !tabs.has(id)) return
    if (action === 'tabs.focus') {
      if (loading) return
      tabs.select(id)
    } else {
      abortPreview(id)
      tabs.close(id)
    }
    const state = tabs.inventory()
    if (await updateTabs(() => publish(deadline))) return state
  }
  relay.on('message', (raw) => {
    const publish = publishInventory
    if (!mux || !publish) return
    let msg: { type?: string; url?: unknown; tabID?: unknown }
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }
    const id = typeof msg?.tabID === 'string' ? msg.tabID : ''
    const error = (message: string) => send({ type: 'error', message })
    if (msg?.type === 'tab.select' || msg?.type === 'tab.close') {
      if (!tabs.has(id)) {
        error('This tab is no longer open.')
        return
      }
      if (syncing || (loading && msg.type === 'tab.select')) {
        error('A preview update is still in progress.')
        return
      }
      void changeTab(msg.type === 'tab.select' ? 'tabs.focus' : 'tabs.close', id, lifetime.signal)
      return
    }
    const opening = msg?.type === 'tab.open'
    const legacy = msg?.type === 'preview'
    if (!legacy && !opening && msg?.type !== 'tab.navigate') return
    if (loading || syncing) {
      error('A preview update is still in progress.')
      return
    }
    if (!legacy && (opening ? tabs.full() : !tabs.has(id))) {
      error(opening ? 'Close a tab before opening another.' : 'This tab is no longer open.')
      return
    }
    // A page shown from a workspace file opens files in its own folder, as its links do.
    const linked =
      msg.type === 'tab.navigate' && typeof msg.url === 'string'
        ? workspacePath(sessionID, msg.url)
        : undefined
    if (linked !== undefined) {
      const current = tabs.file(id)
      if (!current || !linkable(linked, current.scope)) {
        error('A workspace page opens only files in its own folder, except hidden and secret ones.')
        return
      }
      void loadPreview(fileReader(linked, current.scope), id, lifetime.signal)
      return
    }
    const url = typeof msg.url === 'string' && previewURL(msg.url)
    if (!url) {
      error('Use an HTTP URL on localhost or 127.0.0.1, without credentials.')
      return
    }
    void loadPreview(url, legacy ? 'legacy' : opening ? 'open' : id, lifetime.signal)
  })

  async function openTab(value: string, focus: boolean, signal: AbortSignal) {
    const url = previewURL(value)
    if (!url) return
    const id = await loadPreview(url, 'open', signal, { focus, reportError: false })
    if (id) return tabs.inventory().tabs.find((tab) => tab.id === id)
  }

  async function travelTab(id: string, direction: 'back' | 'forward', signal: AbortSignal) {
    const publish = publishInventory
    if (!publish || syncing || loading?.tabID === id || signal.aborted || lifetime.signal.aborted)
      return
    const current = tabs.inventory().tabs.find((tab) => tab.id === id)
    if (!current || !tabs.travel(id, direction)) return current
    if (await updateTabs(() => publish(signal)))
      return tabs.inventory().tabs.find((tab) => tab.id === id)
  }

  /**
   * Reads a workspace file as a preview page. `scope` is the folder a page's links may reach;
   * without it, the file is one OpenCode authorized and its folder becomes the scope.
   */
  function fileReader(path: string, scope?: string) {
    return async (signal: AbortSignal): Promise<PreviewPage> => {
      signal.throwIfAborted()
      const read = await readWorkspaceFile(workspace, path, scope)
      signal.throwIfAborted()
      const url = workspaceURL(session, path)
      const folder = scope ?? folderOf(path)
      const page = describePreview(url, 200, read.mime, read.text, read.truncated, (target) => {
        const next = workspacePath(session, target.href)
        return next !== undefined && linkable(next, folder)
          ? workspaceURL(session, next).href
          : undefined
      })
      return {
        ...page,
        title: page.title === url.host + url.pathname ? path.slice(0, 120) : page.title,
        file: {
          path,
          scope: folder,
          authorized: scope === undefined,
          source: read.text,
          truncated: read.truncated,
        },
      }
    }
  }

  /** The path form of tabs.open: an HTML file in a tab, any other file in the chat's file panel. */
  async function showFile(path: string, signal: AbortSignal): Promise<Shown | undefined> {
    if (!isHtmlPath(path)) {
      if (relay.readyState !== WebSocket.OPEN || signal.aborted) return
      send({ type: 'file', path })
      return { path }
    }
    // Opening the same file again reloads its tab.
    const existing = tabs.showing(workspaceURL(session, path).href)
    const id = await loadPreview(fileReader(path), existing ?? 'open', signal, {
      focus: true,
      reportError: false,
      replace: !!existing,
    })
    const tab = id && tabs.inventory().tabs.find((item) => item.id === id)
    if (tab) return { path, tabID: tab.id, url: tab.url, tab }
  }

  /** The path form of navigate. OpenCode authorized the file, and it is shown to the person. */
  async function navigateFile(id: string, path: string, signal: AbortSignal) {
    if (
      tabs.has(id) &&
      (await loadPreview(fileReader(path), id, signal, { focus: true, reportError: false }))
    )
      return tabs.inventory().tabs.find((tab) => tab.id === id)
  }

  async function navigateTab(id: string, value: string, signal: AbortSignal, replace = false) {
    const linked = workspacePath(session, value)
    if (linked !== undefined) {
      // Only a workspace page's links and reloads name workspace files here.
      const current = tabs.file(id)
      if (!current) return
      const own = replace && current.authorized && current.path === linked
      if (!own && !linkable(linked, current.scope)) return
      const read = own ? fileReader(linked) : fileReader(linked, current.scope)
      if (!(await loadPreview(read, id, signal, { focus: false, reportError: false, replace })))
        return
      return tabs.inventory().tabs.find((tab) => tab.id === id)
    }
    const url = previewURL(value)
    if (
      !url ||
      !tabs.has(id) ||
      !(await loadPreview(url, id, signal, { focus: false, reportError: false, replace }))
    )
      return
    return tabs.inventory().tabs.find((tab) => tab.id === id)
  }

  async function reloadTab(id: string, signal: AbortSignal) {
    const savedURL = tabs.url(id)
    // Inert previews never cache responses, so ignoreCache needs no special handling.
    if (savedURL) return navigateTab(id, savedURL, signal, true)
  }

  async function loadPreview(
    source: URL | ((signal: AbortSignal) => Promise<PreviewPage>),
    target: string,
    signal: AbortSignal,
    { focus = true, reportError = true, replace = false } = {},
  ) {
    const publish = publishInventory
    if (!mux || !publish || loading || syncing || signal.aborted || lifetime.signal.aborted) return
    const legacy = target === 'legacy' && source instanceof URL
    const opening = target === 'open'
    if (opening && tabs.full()) return
    const work = {
      tabID: opening || legacy ? undefined : target,
      controller: new AbortController(),
    }
    loading = work
    const requestSignal = AbortSignal.any([
      lifetime.signal,
      signal,
      work.controller.signal,
      AbortSignal.timeout(8_000),
    ])
    try {
      let page: PreviewPage
      if (source instanceof URL) {
        const { status, mime, text, truncated, capture } = await readPreview(
          mux,
          source,
          requestSignal,
        )
        if (legacy) {
          while (syncing) if (!(await syncing)) return
          if (loading !== work || requestSignal.aborted) return
          send({
            type: 'preview',
            url: source.href,
            status,
            text: text + (truncated ? PREVIEW_TRUNCATION_NOTICE : ''),
          })
          return
        }
        page = { ...describePreview(source, status, mime, text, truncated), request: capture }
      } else page = await source(requestSignal)
      // A close on an unrelated tab can publish while the fetch is pending.
      while (syncing) if (!(await syncing)) return
      if (loading !== work || requestSignal.aborted) return
      const id = opening ? tabs.open(page, { focus }) : target
      if (!opening) tabs.navigate(id, page, { focus, replace })
      if (await updateTabs(() => publish(signal))) return id
    } catch {
      if (reportError && loading === work && !lifetime.signal.aborted)
        send({
          type: 'error',
          message: 'OpenCode blocked the destination, or the preview did not respond.',
        })
    } finally {
      if (loading === work) loading = undefined
    }
  }

  async function start(id: string, path: string) {
    if (active.has(id)) {
      fail('A preview is already attached to this session.')
      return
    }
    active.add(id)
    owns = true
    const { origin, password } = await ownServer()
    const query = new URLSearchParams({ 'location[directory]': path })
    const auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
    const requestLocal = (route: string, body?: unknown, requestSignal = lifetime.signal) =>
      fetch(`${origin}${route}?${query}`, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        signal: requestSignal,
        headers: {
          Authorization: auth,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify({ input: body }) }),
      })
    const session = await requestLocal(
      `/api/session/${id}`,
      undefined,
      AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]),
    )
    if (!session.ok) throw new Error('Session unavailable')
    const result = (await session.json()) as {
      data?: Session
      location?: { directory?: string }
      permissions?: Session['permissions']
    }
    const info = result.data ?? result
    if (info.location?.directory !== path) {
      fail('The OpenCode session moved. Reopen the preview.')
      return
    }
    if (
      info.permissions?.some(
        (rule) => rule.action === 'browser' && rule.resource === '*' && rule.effect === 'allow',
      )
    ) {
      fail('A native browser may already be attached. Detach it first.')
      return
    }
    const binding: Binding = { sessionID: id, connectionID: randomUUID() }
    const endpoint = '/api/rpc/experimental.browser/'
    const attach = new AbortController()
    const closed = AbortSignal.any([attach.signal, lifetime.signal])
    const startup = AbortSignal.any([closed, AbortSignal.timeout(9000)])
    const subscribed = new Promise<void>((onSubscribed, onControlError) => {
      void followBrowserControl(
        origin,
        auth,
        path,
        binding,
        (method, input, signal) => requestLocal(`${endpoint}${method}`, input, signal),
        onSubscribed,
        () => native?.readyState === WebSocket.OPEN && relay.readyState === WebSocket.OPEN,
        closed,
        {
          inventory: tabs.inventory,
          snapshot: tabs.snapshot,
          controls: tabs.controls,
          link: tabs.link,
          request: tabs.request,
          loading: (tabID) => loading?.tabID === tabID,
          scroll: (tabID, deltaY) => {
            if (tabs.scroll(tabID, deltaY) === undefined) return false
            // Only the focused page is on screen in the chat.
            if (tabs.inventory().focusedTabID === tabID) send(tabs.frame())
            return true
          },
          keyFocus: (tabID, step) => {
            if (tabs.moveFocus(tabID, step) === undefined) return false
            if (tabs.inventory().focusedTabID === tabID) send(tabs.frame())
            return true
          },
          focused: tabs.focused,
          target: tabs.target,
          control: tabs.control,
          edit: tabs.edit,
          focusRef: tabs.focusRef,
          changed: (tabID) => {
            if (tabs.inventory().focusedTabID === tabID) send(tabs.frame())
          },
          file: tabs.file,
          showFile,
          navigateFile,
          travel: travelTab,
          stop: stopTab,
          change: changeTab,
          open: openTab,
          reload: reloadTab,
          navigate: navigateTab,
        },
      ).catch((error) => {
        onControlError(error)
        if (!closed.aborted) {
          attach.abort()
          fail('OpenCode browser control disconnected.')
        }
      })
    })
    try {
      await Promise.race([
        subscribed,
        delay(5000, undefined, { signal: startup }).then(() => {
          throw new Error('Browser control subscription timed out')
        }),
      ])
    } catch (error) {
      attach.abort()
      throw error
    }
    void requestLocal(`${endpoint}attach`, { ...binding, version: 4 }, closed)
      .then((res) => res.body?.cancel())
      .catch(() => undefined)
    let upstreamTicket: string | undefined
    try {
      for (let i = 0; i < 15 && !startup.aborted; i++) {
        const res = await requestLocal(
          `${endpoint}tunnel.ticket`,
          { ...binding, protocol: 1 },
          AbortSignal.any([startup, AbortSignal.timeout(2500)]),
        )
        const body = (await res.json()) as { output?: { ticket?: string; protocol?: number } }
        if (res.ok && body.output?.protocol === 1 && /^[\w-]{43}$/.test(body.output.ticket ?? '')) {
          upstreamTicket = body.output.ticket
          break
        }
        await delay(250, undefined, { signal: startup })
      }
      if (!upstreamTicket || startup.aborted) throw new Error('No native ticket')
      const url = new URL(`/api/experimental/browser/tunnel?${query}`, origin)
      url.protocol = 'ws:'
      const ws = new WebSocket(url, {
        handshakeTimeout: 5000,
        perMessageDeflate: false,
        maxPayload: 128 * 1024,
        headers: {
          'x-opencode-browser-ticket': upstreamTicket,
          'x-opencode-browser-session': id,
          'x-opencode-browser-connection': binding.connectionID,
          'x-opencode-browser-protocol': '1',
        },
      })
      native = ws
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve)
        ws.on('error', reject)
        ws.once('close', () => reject(new Error('Native socket closed')))
      })
      if (closed.aborted) {
        ws.close()
        return
      }
      mux = StreamMux.createClientMux({
        get readyState() {
          return ws.readyState
        },
        get bufferedAmount() {
          return ws.bufferedAmount
        },
        send: (data, cb) => ws.send(data, cb),
        close: (code, reason) => ws.close(code, reason),
        terminate: () => ws.terminate(),
        onMessage(listener) {
          const fn = (data: Buffer, binary: boolean) => listener(binary ? data : data.toString())
          ws.on('message', fn)
          return () => ws.off('message', fn)
        },
        onClose(listener) {
          const fn = (code: number, reason: Buffer) => listener(code, reason.toString())
          ws.on('close', fn)
          return () => ws.off('close', fn)
        },
        onError(listener) {
          ws.on('error', listener)
          return () => ws.off('error', listener)
        },
      })
      void mux.closed.then(() => {
        if (!lifetime.signal.aborted) fail('OpenCode closed the browser attachment.')
      })
      publishInventory = async (deadline = lifetime.signal) => {
        const response = await requestLocal(
          `${endpoint}state`,
          { ...binding, state: tabs.inventory() },
          AbortSignal.any([closed, deadline, AbortSignal.timeout(3000)]),
        )
        await response.body?.cancel()
        if (!response.ok) throw new Error('OpenCode rejected preview tab state')
      }
      send({ type: 'ready', tabs: true })
    } finally {
      if (!mux) attach.abort()
    }
  }
}

type Session = {
  location?: { directory?: string }
  permissions?: { action: string; resource: string; effect: string }[]
}

export function previewURL(value: string): URL | undefined {
  if (value.length > 2048) return
  try {
    const url = new URL(value)
    if (
      url.protocol !== 'http:' ||
      (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') ||
      url.username ||
      url.password
    )
      return
    url.hash = ''
    return url
  } catch {
    return
  }
}

const MAX_HEADERS = 100
// Credentials a loopback server may set are never kept for `browser.network.get`.
const SECRET_HEADERS = new Set(['set-cookie', 'cookie', 'authorization', 'proxy-authorization'])

/** Header pairs as sent or received, bounded, with credential values redacted. */
function keepHeaders(pairs: [string, string][]) {
  const headers = pairs.slice(0, MAX_HEADERS).map(([name, value]) => ({
    name: name.slice(0, 256),
    value: SECRET_HEADERS.has(name.toLowerCase()) ? '[redacted]' : value.slice(0, 4096),
  }))
  const truncated =
    pairs.length > MAX_HEADERS ||
    pairs.some(([name, value]) => name.length > 256 || value.length > 4096)
  return { headers, truncated }
}

type PreviewResult = {
  status: number
  mime: string
  text: string
  truncated: boolean
  capture: PreviewRequest
}

async function readPreview(
  mux: StreamMux.ClientMux,
  url: URL,
  signal: AbortSignal,
): Promise<PreviewResult> {
  const socket = await mux.openStream({ host: url.hostname, port: Number(url.port || 80) }, signal)
  const agent = new Agent()
  // This Agent can only use the socket already opened by OpenCode's multiplexer.
  agent.createConnection = () => socket as ReturnType<Agent['createConnection']>
  const timestampMs = Date.now()
  const started = performance.now()
  try {
    return await new Promise<PreviewResult>((resolve, reject) => {
      const req = request(
        url,
        {
          agent,
          signal,
          method: 'GET',
          maxHeaderSize: 8192,
          headers: { Connection: 'close', Accept: 'text/plain, text/html, application/json' },
        },
        (res) => {
          const status = res.statusCode ?? 0
          const mime = (res.headers['content-type'] ?? '').toLowerCase().split(';')[0].trim()
          const sent = keepHeaders(
            req.getRawHeaderNames().map((name) => [name, String(req.getHeader(name) ?? '')]),
          )
          const received = keepHeaders(
            Array.from({ length: res.rawHeaders.length / 2 }, (_, i): [string, string] => [
              res.rawHeaders[2 * i],
              res.rawHeaders[2 * i + 1],
            ]),
          )
          const capture = (body: PreviewRequest['body']): PreviewRequest => ({
            id: `req_${randomUUID()}`,
            url: url.href,
            method: 'GET',
            resourceType: 'document',
            timestampMs,
            statusCode: status,
            durationMs: Math.max(0, Math.round(performance.now() - started)),
            requestHeaders: sent.headers,
            responseHeaders: received.headers,
            headersTruncated: sent.truncated || received.truncated,
            body,
          })
          res.on('error', reject)
          if (status >= 300 && status < 400) {
            res.destroy()
            resolve({
              status,
              mime: '',
              text: 'Redirect not followed.',
              truncated: false,
              capture: capture({ state: 'unavailable', reason: 'notCaptured' }),
            })
            return
          }
          if (!mime.startsWith('text/') && mime !== 'application/json') {
            res.destroy()
            resolve({
              status,
              mime: '',
              text: 'Non-text response omitted.',
              truncated: false,
              capture: capture({ state: 'unavailable', reason: 'binary' }),
            })
            return
          }
          const parts: Buffer[] = []
          let size = 0
          const finish = (bodyTruncated = false) => {
            const decoded = Buffer.concat(parts).toString('utf8')
            const text = clipPreviewText(decoded, MAX_PREVIEW_TEXT)
            const truncated = bodyTruncated || text.length < decoded.length
            resolve({
              status,
              mime,
              text,
              truncated,
              capture: capture(text ? { state: 'text', text, truncated } : { state: 'empty' }),
            })
          }
          res.on('data', (chunk: Buffer) => {
            parts.push(chunk.subarray(0, MAX_PREVIEW - size))
            size += chunk.length
            if (size > MAX_PREVIEW) {
              finish(true)
              res.destroy()
            }
          })
          res.once('end', () => finish())
        },
      )
      req.once('error', reject)
      req.end()
    })
  } finally {
    agent.destroy()
    socket.destroy()
  }
}
