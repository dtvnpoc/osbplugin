import { auditPreview } from './browser-audit.js'
import { clipPreviewText, MAX_PREVIEW_TEXT, type browserTabs } from './browser-tabs.js'
import { isHtmlPath, validWorkspacePath } from './browser-workspace.js'
import { buttonAction, type FieldChange } from './browser-form.js'

type Tabs = ReturnType<typeof browserTabs>
type Inventory = ReturnType<Tabs['inventory']>

const CONTROL = 'rpc.experimental.browser.control'
const MAX_LINE = 16 * 1024
// Matches OpenCode's browser wait limits.
const MAX_WAIT_MS = 30_000
const WAIT_POLL_MS = 100

type Binding = { sessionID: string; connectionID: string }
type LocalRpc = (method: string, input: unknown, signal: AbortSignal) => Promise<Response>

type TabActions = {
  inventory: () => Inventory
  snapshot: Tabs['snapshot']
  controls: Tabs['controls']
  link: Tabs['link']
  /** Moves keyboard focus like Tab or Shift+Tab and updates the chat view. */
  keyFocus: (id: string, step: 1 | -1) => boolean
  focused: Tabs['focused']
  target: Tabs['target']
  control: Tabs['control']
  edit: Tabs['edit']
  focusRef: Tabs['focusRef']
  /** Shows a tab's in-place change, such as form state or focus, in the chat view. */
  changed: (id: string) => void
  request: Tabs['request']
  /** Whether a preview fetch for this tab is still running. */
  loading: (id: string) => boolean
  /** Scrolls the tab's current page and updates the chat view. False when the tab is gone. */
  scroll: (id: string, deltaY: number) => boolean
  stop: (id: string) => void
  travel: (
    id: string,
    direction: 'back' | 'forward',
    signal: AbortSignal,
  ) => Promise<Inventory['tabs'][number] | undefined>
  change: (
    action: 'tabs.focus' | 'tabs.close',
    id: string,
    signal: AbortSignal,
  ) => Promise<Inventory | undefined>
  open: (
    url: string,
    focus: boolean,
    signal: AbortSignal,
  ) => Promise<Inventory['tabs'][number] | undefined>
  reload: (id: string, signal: AbortSignal) => Promise<Inventory['tabs'][number] | undefined>
  navigate: (
    id: string,
    url: string,
    signal: AbortSignal,
  ) => Promise<Inventory['tabs'][number] | undefined>
  /** The workspace file the tab's current document shows, if any. */
  file: Tabs['file']
  /**
   * Shows a workspace file OpenCode authorized: an HTML page in a tab (reusing one that shows it),
   * any other file in the chat's file panel.
   */
  showFile: (path: string, signal: AbortSignal) => Promise<Shown | undefined>
  /** Moves a tab to an HTML workspace file OpenCode authorized. */
  navigateFile: (
    id: string,
    path: string,
    signal: AbortSignal,
  ) => Promise<Inventory['tabs'][number] | undefined>
}

/** OpenCode's answer shape for the path forms of `tabs.open` and `navigate`. */
export type Shown = { path: string; tabID?: string; url?: string; tab?: Inventory['tabs'][number] }

type Command = {
  action?: {
    type?: string
    tabID?: string
    action?: string
    url?: unknown
    focus?: boolean
    frameID?: string
    ref?: string
    depth?: number
    boxes?: boolean
    interactive?: boolean
    maxChars?: number
    maxLines?: number
    text?: string
    condition?: string
    timeoutMs?: number
    urlContains?: string
    resourceType?: string
    limit?: number
    id?: string
    includeBody?: boolean
    includeResponseBody?: boolean
    maxBodyChars?: number
    button?: string
    count?: number
    modifiers?: unknown[]
    deltaX?: number
    deltaY?: number
    key?: string
    path?: string
    checked?: boolean
    values?: unknown[]
    fields?: unknown[]
  }
  generation?: number
  inspect?: boolean
  target?: unknown
  files?: unknown[]
}

function fetchesPreview(type?: string) {
  return (
    type === 'reload' ||
    type === 'navigate' ||
    type === 'tabs.open' ||
    type === 'click' ||
    // Enter on a focused link follows it.
    type === 'press' ||
    // The path forms of tabs.open and navigate read a workspace file.
    type === 'preview' ||
    type === 'navigate.path'
  )
}

/** Commands that may outlast the short control deadline; they run in order without blocking the event reader. */
function longRunning(type?: string) {
  return fetchesPreview(type) || type === 'wait'
}

/** OpenCode's address match: a `*` glob matches the whole address, plain text matches anywhere in it. */
export function matchesURL(url: string, pattern: string) {
  if (!pattern.includes('*')) return url.includes(pattern)
  const parts = pattern.split(/\*+/)
  const first = parts.shift() ?? ''
  const last = parts.pop() ?? ''
  if (!url.startsWith(first) || !url.endsWith(last)) return false
  let offset = first.length
  for (const part of parts) {
    const found = url.indexOf(part, offset)
    if (found < 0) return false
    offset = found + part.length
  }
  return offset + last.length <= url.length
}

const normalized = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase()

/** OpenCode's `NetworkRequest` for a completed preview fetch; an HTTP error status is still completed. */
function networkSummary(request: NonNullable<ReturnType<Tabs['request']>>) {
  const { id, url, method, resourceType, timestampMs, statusCode, durationMs } = request
  return { id, url, method, resourceType, timestampMs, statusCode, state: 'completed', durationMs }
}

/** Consume only upstream command notifications for this attachment. Never forward page commands. */
export async function followBrowserControl(
  origin: string,
  authorization: string,
  directory: string,
  binding: Binding,
  call: LocalRpc,
  ready: () => void,
  isLive: () => boolean,
  signal: AbortSignal,
  tabs: TabActions,
) {
  const failed = new AbortController()
  signal = AbortSignal.any([signal, failed.signal])
  const res = await fetch(`${origin}/api/event?types=${encodeURIComponent(CONTROL)}`, {
    headers: { Authorization: authorization, Accept: 'text/event-stream' },
    redirect: 'error',
    signal,
  })
  if (!res.ok || !res.body || !res.headers.get('content-type')?.startsWith('text/event-stream'))
    throw new Error('OpenCode browser control unavailable')

  const decoder = new TextDecoder()
  let buffer = ''
  let data = ''
  let subscribed = false
  const queued = new Map<string, AbortController>()
  let pending = Promise.resolve()
  const waiting = new Set<Promise<void>>()
  let ordered = 0
  function enqueue(id: string, run: (signal: AbortSignal) => Promise<void>, parallel = false) {
    if (queued.has(id)) return
    if (queued.size >= 16) throw new Error('Too many pending browser commands')
    const controller = new AbortController()
    queued.set(id, controller)
    const start = () => run(AbortSignal.any([signal, controller.signal]))
    const settle = (task: Promise<void>) =>
      task
        .catch((error) => failed.abort(error))
        .finally(() => {
          queued.delete(id)
        })
    // A wait must not hold back a later navigation that would satisfy it.
    if (parallel) {
      const task = settle(start()).finally(() => waiting.delete(task))
      waiting.add(task)
      return
    }
    ordered++
    pending = settle(pending.then(start)).finally(() => {
      ordered--
    })
  }
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true })
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end).replace(/\r$/, '')
        buffer = buffer.slice(end + 1)
        if (line.startsWith('data:')) {
          if (data.length + line.length > MAX_LINE)
            throw new Error('Oversized browser control event')
          data += `${line.slice(5).replace(/^ /, '')}\n`
        } else if (!line && data) {
          const event = JSON.parse(data)
          data = ''
          if (event?.type === 'server.connected' && !subscribed) {
            subscribed = true
            ready()
          } else if (
            event?.type === CONTROL &&
            event.location?.directory === directory &&
            event.data?.connectionID === binding.connectionID &&
            typeof event.data.requestID === 'string' &&
            /^[a-f\d-]{36}$/i.test(event.data.requestID) &&
            isLive()
          ) {
            const request = { ...binding, requestID: event.data.requestID }
            if (event.data.type === 'cancel') {
              queued.get(request.requestID)?.abort()
              continue
            }
            if (event.data.type !== 'command' || queued.has(request.requestID)) continue
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)])
            const command = await call('command', request, deadline)
            if (!command.ok) {
              await command.body?.cancel()
              // A request may have been cancelled before we could fetch it.
              if (command.status === 400) continue
              throw new Error('OpenCode browser command unavailable')
            }
            const { output } = (await command.json()) as { output?: Command }
            const run = (requestSignal: AbortSignal) =>
              respond(call, request, requestSignal, isLive, tabs, output)
            // Keep normal commands ordered while a fetch runs. A stop must not wait for it,
            // and waits run beside the queue.
            const type = output?.action?.type
            if (type === 'stop') await run(signal)
            else if (type === 'wait') enqueue(request.requestID, run, true)
            else if (ordered || fetchesPreview(type)) enqueue(request.requestID, run)
            else await run(signal)
          }
        }
      }
      if (buffer.length > MAX_LINE) throw new Error('Oversized browser control line')
    }
    signal.throwIfAborted()
    throw new Error('OpenCode browser control disconnected')
  } finally {
    failed.abort()
    await Promise.all([pending, ...waiting])
  }
}

async function respond(
  call: LocalRpc,
  request: Binding & { requestID: string },
  signal: AbortSignal,
  isLive: () => boolean,
  tabs: TabActions,
  output: Command | undefined,
) {
  if (!isLive() || signal.aborted) return
  // Preview fetches and waits have their own timeouts. Keep the short deadline for control RPCs.
  const outcome = await dispatchCommand(
    output,
    tabs,
    longRunning(output?.action?.type)
      ? signal
      : AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  )
  if (!isLive() || signal.aborted) return
  const result = await call(
    'result',
    { ...request, outcome },
    AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  )
  await result.body?.cancel()
  if (!result.ok && result.status !== 400) throw new Error('OpenCode browser result rejected')
}

async function dispatchCommand(output: Command | undefined, tabs: TabActions, signal: AbortSignal) {
  const success = (value: unknown) => ({ type: 'success', result: { value, files: [] } })
  const failure = (code: string, message: string) => ({ type: 'failure', code, message })
  if (!output?.inspect && !output?.target && Array.isArray(output?.files) && !output.files.length) {
    const action = output.action
    if (action?.type === 'tabs.list') return success(tabs.inventory())
    if (action?.type === 'tabs.open') {
      if (typeof action.url !== 'string')
        return failure('unsupported', 'Opening a preview requires a loopback HTTP URL.')
      const opened = signal.aborted
        ? undefined
        : await tabs.open(action.url, action.focus !== false, signal)
      return opened
        ? success(opened)
        : failure(
            'navigation_failed',
            'Could not open the preview. Use an allowed loopback HTTP URL and make sure a tab slot is available.',
          )
    }
    // The path form of tabs.open. OpenCode checked the file is inside the workspace and readable.
    if (action?.type === 'preview') {
      if (typeof action.path !== 'string' || !validWorkspacePath(action.path))
        return failure('preview_unavailable', 'This is not a workspace file the preview can show.')
      const shown = signal.aborted ? undefined : await tabs.showFile(action.path, signal)
      return shown
        ? success(shown)
        : failure(
            'preview_unavailable',
            'The preview could not show this workspace file. Close a tab if six are open.',
          )
    }
    if (action?.type === 'dialog' && action.action !== 'get') {
      return failure('unsupported', 'OSB browser preview only supports reading dialog state.')
    }
    if (
      action?.type === 'tabs.focus' ||
      action?.type === 'tabs.close' ||
      action?.type === 'reload' ||
      action?.type === 'stop' ||
      action?.type === 'back' ||
      action?.type === 'forward' ||
      action?.type === 'navigate' ||
      action?.type === 'frames' ||
      action?.type === 'snapshot' ||
      action?.type === 'find' ||
      action?.type === 'dialog' ||
      action?.type === 'files.list' ||
      action?.type === 'console' ||
      action?.type === 'network.list' ||
      action?.type === 'network.get' ||
      action?.type === 'wait' ||
      action?.type === 'click' ||
      action?.type === 'hover' ||
      action?.type === 'scroll' ||
      action?.type === 'press' ||
      action?.type === 'lighthouse' ||
      action?.type === 'files.get' ||
      action?.type === 'navigate.path' ||
      action?.type === 'fill' ||
      action?.type === 'fill_form' ||
      action?.type === 'select' ||
      action?.type === 'check'
    ) {
      const tab = tabs.inventory().tabs.find(({ id }) => id === action.tabID)
      if (!tab) return failure('tab_unavailable', 'The preview tab is not open in this attachment.')
      if (tab.generation !== output.generation)
        return failure('document_changed', 'The preview changed before this command ran.')
      if (action.type === 'wait') return waitFor(action, tab.id, tabs, signal)
      if (action.type === 'press') return pressKey(action.key, tab, tabs, signal)
      if (
        action.type === 'fill' ||
        action.type === 'select' ||
        action.type === 'check' ||
        action.type === 'fill_form'
      )
        return editForm(action, tab, tabs)
      // Previews never keep downloads or captures, so no file ID names one.
      if (action.type === 'files.get')
        return failure(
          'operation_failed',
          'No file has this ID in the preview tab. Preview tabs keep no downloads or captures; browser.files.list lists none.',
        )
      if (action.type === 'navigate.path') {
        if (
          typeof action.path !== 'string' ||
          !validWorkspacePath(action.path) ||
          !isHtmlPath(action.path)
        )
          return failure('preview_unavailable', 'Only an HTML workspace file can replace a page.')
        const moved = signal.aborted
          ? undefined
          : await tabs.navigateFile(tab.id, action.path, signal)
        return moved
          ? success({ path: action.path, tabID: moved.id, url: moved.url, tab: moved })
          : failure('preview_unavailable', 'The preview could not read this workspace file.')
      }
      if (action.type === 'lighthouse') {
        const file = tabs.file(tab.id)
        // A workspace file has no HTTP response: audit its source as the page OpenCode showed.
        const saved =
          tabs.request(tab.id) ??
          (file && {
            url: tab.url,
            statusCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: isHtmlPath(file.path) ? 'text/html' : 'text/plain' },
            ],
            body: { state: 'text' as const, text: file.source, truncated: file.truncated },
          })
        const audit = saved ? auditPreview(saved) : 'no_source'
        if (audit === 'not_html')
          return failure('unsupported', 'Preview audits only check HTML pages.')
        if (audit === 'no_source')
          return failure('operation_failed', 'The preview kept no HTML source for this page.')
        return success({ tab, files: [], ...audit })
      }
      if (action.type === 'scroll') {
        const delta = (value: unknown) =>
          Number.isInteger(value) && Math.abs(value as number) <= 10_000
        if (!delta(action.deltaY) || (action.deltaX !== undefined && !delta(action.deltaX)))
          return failure('operation_failed', 'Scroll needs whole-pixel deltas up to 10000.')
        // Preview text wraps, so there is no horizontal overflow: deltaX has nothing to move.
        return tabs.scroll(tab.id, action.deltaY as number)
          ? success(tab)
          : failure('tab_unavailable', 'The preview tab is not open in this attachment.')
      }
      if (action.type === 'click' || action.type === 'hover') {
        const link = typeof action.ref === 'string' ? tabs.link(tab.id, action.ref) : 'unknown'
        if (link === undefined)
          return failure('tab_unavailable', 'The preview tab is not open in this attachment.')
        if (link === 'stale')
          return failure(
            'stale_ref',
            'This ref is from an earlier document in the preview tab. Take a new snapshot with interactive: true.',
          )
        if (link === 'unknown')
          return failure(
            'operation_failed',
            'No element in the preview tab has this ref. Take a snapshot with interactive: true for current refs.',
          )
        // Nothing runs in the page, so pointing at an element has no effect.
        if (action.type === 'hover') return success(tab)
        if (
          (action.button !== undefined && action.button !== 'left') ||
          (action.count !== undefined && action.count !== 1 && action.count !== 2) ||
          (Array.isArray(action.modifiers) && action.modifiers.length)
        )
          return failure(
            'unsupported',
            'Preview clicks only use the left button with no modifier keys, in the same tab.',
          )
        if (link === 'control') return clickControl(action.ref as string, tab, tabs)
        const followed = signal.aborted ? undefined : await tabs.navigate(tab.id, link.url, signal)
        return followed
          ? success(followed)
          : failure('navigation_failed', 'Could not follow the link in the preview.')
      }
      if (action.type === 'snapshot' || action.type === 'find') {
        const query = action.type === 'find' ? action.text : undefined
        if (action.type === 'find' && typeof query !== 'string')
          return failure('operation_failed', 'A literal search query is required.')
        if (
          (action.frameID !== undefined && action.frameID !== 'main') ||
          action.ref !== undefined ||
          action.depth !== undefined ||
          action.boxes
        ) {
          const operation = action.type === 'snapshot' ? 'Preview snapshots' : 'Preview searches'
          return failure(
            'unsupported',
            `${operation} only support saved main-document text and its links.`,
          )
        }
        const maxChars = Math.min(action.maxChars ?? MAX_PREVIEW_TEXT, MAX_PREVIEW_TEXT)
        const saved = action.interactive
          ? tabs.controls(tab.id, maxChars, action.maxLines ?? Infinity, query)
          : tabs.snapshot(tab.id, maxChars, action.maxLines ?? Infinity, query)
        return saved
          ? success({ tab, ...saved })
          : failure('tab_unavailable', 'The preview tab is not open in this attachment.')
      }
      if (action.type === 'back' || action.type === 'forward') {
        const restored = signal.aborted ? undefined : await tabs.travel(tab.id, action.type, signal)
        return restored
          ? success(restored)
          : failure('operation_failed', `Could not go ${action.type} in the preview tab.`)
      }
      if (action.type === 'stop') {
        if (signal.aborted) return failure('operation_failed', 'The preview could not be stopped.')
        tabs.stop(tab.id)
        return success(tab)
      }
      if (action.type === 'navigate') {
        if (typeof action.url !== 'string')
          return failure('unsupported', 'Preview navigation requires a loopback HTTP URL.')
        const navigated = signal.aborted
          ? undefined
          : await tabs.navigate(tab.id, action.url, signal)
        return navigated
          ? success(navigated)
          : failure(
              'navigation_failed',
              'Could not navigate the preview. Use an allowed loopback HTTP URL.',
            )
      }
      if (action.type === 'reload') {
        const refreshed = signal.aborted ? undefined : await tabs.reload(tab.id, signal)
        return refreshed
          ? success(refreshed)
          : failure('navigation_failed', 'The preview could not be reloaded.')
      }
      if (action.type === 'tabs.focus' || action.type === 'tabs.close') {
        const state = signal.aborted ? undefined : await tabs.change(action.type, tab.id, signal)
        if (!state) {
          const verb = action.type === 'tabs.focus' ? 'selected' : 'closed'
          return failure('operation_failed', `The preview tab could not be ${verb}.`)
        }
        return success(action.type === 'tabs.close' ? state : tab)
      }
      // Inert previews do not retain downloads or captures, run scripts, or load embedded frames.
      if (action.type === 'files.list') return success({ tab, files: [] })
      if (action.type === 'dialog') return success({ tab, dialog: null })
      if (action.type === 'console')
        return success({ tab, messages: [], truncated: false, dropped: 0 })
      // The only request a preview makes is the one that loaded its current document.
      const captured = tabs.request(tab.id)
      if (action.type === 'network.list') {
        const listed =
          captured &&
          (action.urlContains === undefined || captured.url.includes(action.urlContains)) &&
          (action.resourceType === undefined || action.resourceType === captured.resourceType)
        return success({
          tab,
          requests: listed && (action.limit ?? 100) >= 1 ? [networkSummary(captured)] : [],
          truncated: false,
          dropped: 0,
        })
      }
      if (action.type === 'network.get') {
        if (!captured || captured.id !== action.id)
          return failure(
            'operation_failed',
            'No retained request has this ID in the preview tab. Call browser.network.list for current IDs.',
          )
        const limit = Math.min(Math.max(1, action.maxBodyChars ?? 20_000), 20_000)
        const body = captured.body
        const text = body.state === 'text' ? clipPreviewText(body.text, limit) : undefined
        return success({
          tab,
          request: networkSummary(captured),
          requestHeaders: captured.requestHeaders,
          responseHeaders: captured.responseHeaders,
          headersTruncated: captured.headersTruncated,
          // A preview only sends GET requests, which have no body.
          requestBody: action.includeBody ? { state: 'empty' } : { state: 'notRequested' },
          responseBody:
            !action.includeBody && !action.includeResponseBody
              ? { state: 'notRequested' }
              : body.state === 'text'
                ? {
                    state: 'text',
                    text,
                    truncated: body.truncated || text!.length < body.text.length,
                  }
                : body,
        })
      }
      return success({ tab, frames: [{ id: 'main', url: tab.url, name: '' }] })
    }
  }
  return failure('unsupported', 'OSB browser preview does not support this command.')
}

type Tab = Inventory['tabs'][number]
const ok = (value: unknown) => ({ type: 'success', result: { value, files: [] } })
const fail = (code: string, message: string) => ({ type: 'failure', code, message })
const gone = () => fail('tab_unavailable', 'The preview tab is not open in this attachment.')
const SUBMIT_REFUSAL =
  'Preview forms never submit: sending form data needs a real browser. The field values are kept in the preview; read them with snapshot({ interactive: true }).'

/** Resolves a ref that must name a form control, or the failure to return. */
function controlRef(ref: unknown, tab: Tab, tabs: TabActions) {
  const target = typeof ref === 'string' ? tabs.target(tab.id, ref) : 'unknown'
  if (target === undefined) return gone()
  if (target === 'stale')
    return fail(
      'stale_ref',
      'This ref is from an earlier document in the preview tab. Take a new snapshot with interactive: true.',
    )
  if (target === 'unknown')
    return fail(
      'operation_failed',
      'No element in the preview tab has this ref. Take a snapshot with interactive: true for current refs.',
    )
  if (target.kind === 'link')
    return fail('operation_failed', 'This ref names a link, not a form control.')
  return target.index
}

/** Clicking a control focuses it and does what a browser does without script or submission. */
function clickControl(ref: string, tab: Tab, tabs: TabActions) {
  const index = controlRef(ref, tab, tabs)
  if (typeof index !== 'number') return index
  const control = tabs.control(tab.id, index)!
  if (control.disabled) return fail('operation_failed', 'This control is disabled.')
  if (control.role === 'button') {
    const kind = buttonAction(control)
    if (kind === 'submit') return fail('unsupported', SUBMIT_REFUSAL)
    if (kind === 'reset') {
      const error = tabs.edit(tab.id, [{ index, change: { type: 'reset' } }])
      if (error === undefined) return gone()
    }
    // A plain button only runs script, which never runs here.
  } else if (control.role === 'checkbox' || control.role === 'radio') {
    const error = tabs.edit(tab.id, [{ index, change: { type: 'toggle' } }])
    if (error === undefined) return gone()
    if (error) return fail(error.code, error.message)
  }
  tabs.focusRef(tab.id, ref)
  tabs.changed(tab.id)
  return ok(tab)
}

const fieldRef = (field: Record<string, unknown>) => field.ref
/** fill, select, check and fill_form, applied to the preview's form state and never submitted. */
function editForm(action: NonNullable<Command['action']>, tab: Tab, tabs: TabActions) {
  const raw =
    action.type === 'fill_form'
      ? Array.isArray(action.fields)
        ? (action.fields as Record<string, unknown>[])
        : []
      : [
          action.type === 'fill'
            ? { ref: action.ref, type: 'text', value: action.text }
            : action.type === 'select'
              ? { ref: action.ref, type: 'select', values: action.values }
              : { ref: action.ref, type: 'check', checked: action.checked },
        ]
  const edits: { index: number; change: FieldChange }[] = []
  for (const [position, field] of raw.entries()) {
    const index = controlRef(fieldRef(field), tab, tabs)
    const where = action.type === 'fill_form' ? `Field ${position + 1}: ` : ''
    if (typeof index !== 'number')
      return { ...index, message: where + (index as { message: string }).message }
    const change: FieldChange | undefined =
      field.type === 'text' && typeof field.value === 'string'
        ? { type: 'text', value: field.value }
        : field.type === 'select' &&
            Array.isArray(field.values) &&
            field.values.every((value) => typeof value === 'string')
          ? { type: 'select', values: field.values as string[] }
          : field.type === 'check' && typeof field.checked === 'boolean'
            ? { type: 'check', checked: field.checked }
            : undefined
    if (!change) return fail('operation_failed', `${where}This field change is not valid.`)
    edits.push({ index, change })
  }
  const error = tabs.edit(tab.id, edits)
  if (error === undefined) return gone()
  if (error) {
    const where = action.type === 'fill_form' ? `Field ${error.at + 1}: ` : ''
    const message =
      action.type === 'fill_form' ? `${where}${error.message} No field changed.` : error.message
    return fail(error.code, message)
  }
  if (edits.length) tabs.changed(tab.id)
  return ok(tab)
}

// Keys that move through a page without script. Arrow keys and Page/Home/End scroll it.
const SCROLL_KEYS: Record<string, number | 'top' | 'bottom'> = {
  arrowdown: 40,
  arrowup: -40,
  pagedown: 400,
  pageup: -400,
  space: 400,
  ' ': 400,
  home: 'top',
  end: 'bottom',
}

/**
 * Keys the inert preview understands: Tab and Shift+Tab move focus through links and form
 * controls, Enter follows a focused link, characters and Backspace edit a focused text field,
 * Space and arrows work a focused checkbox, radio, button or dropdown, and otherwise scrolling
 * keys move the page. Anything else would need page script, so it is refused rather than ignored.
 */
async function pressKey(key: unknown, tab: Tab, tabs: TabActions, signal: AbortSignal) {
  const raw = typeof key === 'string' ? key.trim() : ''
  const name = raw.toLowerCase()
  if (name === 'tab' || name === 'shift+tab')
    return tabs.keyFocus(tab.id, name === 'tab' ? 1 : -1) ? ok(tab) : gone()
  const focused = tabs.focused(tab.id)
  if (focused === undefined) return gone()
  const control =
    focused?.target.kind === 'control'
      ? { index: focused.target.index, ...tabs.control(tab.id, focused.target.index)! }
      : undefined
  const edit = (change: FieldChange) => {
    const error = tabs.edit(tab.id, [{ index: control!.index, change }])
    if (error === undefined) return gone()
    if (error) return fail(error.code, error.message)
    tabs.changed(tab.id)
    return ok(tab)
  }
  if (name === 'enter') {
    if (focused?.target.kind === 'link') {
      const followed = signal.aborted
        ? undefined
        : await tabs.navigate(tab.id, focused.target.link.url, signal)
      return followed
        ? ok(followed)
        : fail('navigation_failed', 'Could not follow the focused link in the preview.')
    }
    // With nothing focused, Enter reaches the document body, which does nothing.
    if (!control) return ok(tab)
    if (control.type === 'textarea') return edit({ type: 'type', text: '\n' })
    if (control.role === 'button') return clickControl(focused!.ref, tab, tabs)
    // Enter in a form's field submits the form, which a preview never does.
    if (control.form >= 0 && control.role !== 'combobox' && control.role !== 'listbox')
      return fail('unsupported', SUBMIT_REFUSAL)
    return ok(tab)
  }
  if (control?.role === 'textbox') {
    if (name === 'backspace') return edit({ type: 'backspace' })
    if (name === 'space') return edit({ type: 'type', text: ' ' })
    const typed = /^shift\+(.)$/iu.exec(raw)?.[1]?.toUpperCase() ?? raw
    if (Array.from(typed).length === 1) return edit({ type: 'type', text: typed })
    // The caret stays at the end of the text, so moving it changes nothing.
    if (['arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'home', 'end', 'delete'].includes(name))
      return ok(tab)
  }
  if (control && (name === 'space' || name === ' ')) {
    if (control.role === 'checkbox' || control.role === 'radio') return edit({ type: 'toggle' })
    if (control.role === 'button') return clickControl(focused!.ref, tab, tabs)
  }
  if (control?.role === 'combobox' && ['arrowdown', 'arrowup'].includes(name))
    return edit({ type: 'step', delta: name === 'arrowdown' ? 1 : -1 })
  if (control?.role === 'radio' && name.startsWith('arrow'))
    return fail(
      'unsupported',
      'Use check on the radio button to choose; arrow keys do not move between radios in the preview.',
    )
  const scroll = SCROLL_KEYS[name]
  if (scroll !== undefined) {
    const delta = scroll === 'top' ? -Infinity : scroll === 'bottom' ? Infinity : scroll
    return tabs.scroll(tab.id, delta) ? ok(tab) : gone()
  }
  return fail(
    'unsupported',
    "Preview pages run no script. Supported keys: Tab, Shift+Tab, Enter, arrow keys, PageUp, PageDown, Space, Home and End, plus characters and Backspace in a focused text field. Use fill to replace a field's text.",
  )
}

/**
 * Waits on the saved preview: its load state, its saved main-document text or its address.
 * Text matches ignore case and runs of whitespace. Nothing runs in the page, so only a
 * navigation, reload or history change can make text appear or disappear.
 */
async function waitFor(
  action: NonNullable<Command['action']>,
  id: string,
  tabs: TabActions,
  signal: AbortSignal,
) {
  const success = (value: unknown) => ({ type: 'success', result: { value, files: [] } })
  const failure = (code: string, message: string) => ({ type: 'failure', code, message })
  const { condition, text, url } = action
  if (action.frameID !== undefined && action.frameID !== 'main')
    return failure('unsupported', 'Preview waits only support the main document.')
  if (
    condition !== 'load' &&
    condition !== 'text' &&
    condition !== 'textGone' &&
    condition !== 'delay' &&
    condition !== 'url'
  )
    return failure('unsupported', 'Preview waits support load, text, textGone, url and delay.')
  if ((condition === 'text' || condition === 'textGone') && (typeof text !== 'string' || !text))
    return failure('operation_failed', 'A wait for text requires the text to look for.')
  if (condition === 'url' && (typeof url !== 'string' || !url))
    return failure('operation_failed', 'A wait for an address requires url.')
  const requested = typeof action.timeoutMs === 'number' ? action.timeoutMs : 10_000
  const timeoutMs = Math.min(MAX_WAIT_MS, Math.max(1, Math.round(requested) || 1))
  const deadline = Date.now() + timeoutMs
  const wanted = typeof text === 'string' ? normalized(text) : ''
  const met = (current: Inventory['tabs'][number]) => {
    if (condition === 'load') return !tabs.loading(id)
    if (condition === 'url') return matchesURL(current.url, url as string)
    const saved = normalized(tabs.snapshot(id, MAX_PREVIEW_TEXT, Infinity)?.content ?? '')
    return saved.includes(wanted) === (condition === 'text')
  }
  for (;;) {
    const current = tabs.inventory().tabs.find((tab) => tab.id === id)
    if (!current)
      return failure('tab_unavailable', 'The preview tab is not open in this attachment.')
    const remaining = deadline - Date.now()
    if (condition === 'delay' ? remaining <= 0 : met(current)) return success(current)
    if (remaining <= 0) {
      const after = `${timeoutMs} ms`
      return failure(
        'condition_unmet',
        condition === 'load'
          ? `The preview was still loading after ${after}.`
          : condition === 'url'
            ? `The address was ${current.url} after ${after}.`
            : condition === 'text'
              ? `Text "${text}" was not in the saved preview within ${after}.`
              : `Text "${text}" was still in the saved preview after ${after}.`,
      )
    }
    const paused = await new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false)
      const done = (value: boolean) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        resolve(value)
      }
      const cancel = () => done(false)
      const timer = setTimeout(
        () => done(true),
        condition === 'delay' ? remaining : Math.min(WAIT_POLL_MS, remaining),
      )
      signal.addEventListener('abort', cancel, { once: true })
    })
    if (!paused) return failure('operation_failed', 'The wait was cancelled.')
  }
}
