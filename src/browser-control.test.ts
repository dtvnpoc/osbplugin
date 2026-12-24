import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { followBrowserControl } from './browser-control.js'
import { browserTabs, describePreview } from './browser-tabs.js'

test('browser control scopes commands to this attachment and document generation', async (t) => {
  const binding = { sessionID: 'ses_test', connectionID: randomUUID() }
  const tabs = browserTabs()
  const url = 'http://localhost:3000/preview'
  tabs.open(
    describePreview(
      new URL(url),
      200,
      'text/html',
      '<title>Preview</title><p>Do not return this body</p>',
    ),
  )
  const tab = tabs.inventory().tabs[0]
  tabs.open(describePreview(new URL('/other', url), 200, 'text/plain', 'Other tab'))
  const initialInventory = tabs.inventory()
  const focused: string[] = []
  const frame = { type: 'frames', tabID: tab.id }
  const dialog = { type: 'dialog', tabID: tab.id, action: 'get' }
  const command = (action: unknown, extra: Record<string, unknown> = {}) => ({
    action,
    files: [],
    ...extra,
  })
  const commands = new Map<string, ReturnType<typeof command>>([
    [randomUUID(), command({ type: 'tabs.list' })],
    [randomUUID(), command(frame, { generation: tab.generation })],
    [
      randomUUID(),
      command({ ...frame, tabID: `tab_${randomUUID()}` }, { generation: tab.generation }),
    ],
    [randomUUID(), command(frame, { generation: tab.generation + 1 })],
    [randomUUID(), command(frame)],
    [randomUUID(), command(frame, { inspect: true })],
    [
      randomUUID(),
      command(frame, { generation: tab.generation, target: { key: 'test', resources: [] } }),
    ],
    [randomUUID(), command(frame, { generation: tab.generation, files: [{}] })],
    [randomUUID(), command({ type: 'tabs.open' })],
    [randomUUID(), command(dialog, { generation: tab.generation })],
    [
      randomUUID(),
      command({ ...dialog, tabID: `tab_${randomUUID()}` }, { generation: tab.generation }),
    ],
    [randomUUID(), command(dialog, { generation: tab.generation + 1 })],
    [randomUUID(), command({ ...dialog, action: 'accept' }, { generation: tab.generation })],
    [randomUUID(), command({ ...dialog, action: 'dismiss' }, { generation: tab.generation })],
    [randomUUID(), command({ type: 'files.list', tabID: tab.id }, { generation: tab.generation })],
    [
      randomUUID(),
      command({ type: 'files.list', tabID: tab.id }, { generation: tab.generation + 1 }),
    ],
    [randomUUID(), command({ type: 'files.get', tabID: tab.id }, { generation: tab.generation })],
    [
      randomUUID(),
      command(
        { type: 'console', tabID: tab.id, level: 'warning', limit: 1 },
        { generation: tab.generation },
      ),
    ],
    [randomUUID(), command({ type: 'console', tabID: tab.id }, { generation: tab.generation + 1 })],
    [
      randomUUID(),
      command({ type: 'console', tabID: `tab_${randomUUID()}` }, { generation: tab.generation }),
    ],
    [
      randomUUID(),
      command(
        {
          type: 'network.list',
          tabID: tab.id,
          urlContains: '/preview',
          resourceType: 'document',
          limit: 1,
        },
        { generation: tab.generation },
      ),
    ],
    [
      randomUUID(),
      command({ type: 'network.list', tabID: tab.id }, { generation: tab.generation + 1 }),
    ],
    [
      randomUUID(),
      command(
        { type: 'network.list', tabID: `tab_${randomUUID()}` },
        { generation: tab.generation },
      ),
    ],
    [randomUUID(), command({ type: 'network.get', tabID: tab.id }, { generation: tab.generation })],
    [randomUUID(), command({ type: 'tabs.focus', tabID: tab.id }, { generation: tab.generation })],
    [
      randomUUID(),
      command({ type: 'tabs.focus', tabID: initialInventory.focusedTabID }, { generation: 0 }),
    ],
    [
      randomUUID(),
      command({ type: 'tabs.focus', tabID: tab.id }, { generation: tab.generation + 1 }),
    ],
    [
      randomUUID(),
      command({ type: 'tabs.focus', tabID: `tab_${randomUUID()}` }, { generation: tab.generation }),
    ],
    [
      randomUUID(),
      command({ type: 'tabs.close', tabID: tab.id }, { generation: tab.generation + 1 }),
    ],
    [
      randomUUID(),
      command({ type: 'tabs.close', tabID: `tab_${randomUUID()}` }, { generation: tab.generation }),
    ],
    [randomUUID(), command({ type: 'tabs.close', tabID: tab.id }, { generation: tab.generation })],
    [randomUUID(), command({ type: 'tabs.close', tabID: tab.id }, { generation: tab.generation })],
    [randomUUID(), command({ type: 'reload', tabID: tab.id }, { generation: 0 })],
    [
      randomUUID(),
      command({ type: 'reload', tabID: initialInventory.focusedTabID }, { generation: 1 }),
    ],
    [
      randomUUID(),
      command(
        { type: 'reload', tabID: initialInventory.focusedTabID, ignoreCache: true },
        { generation: 0 },
      ),
    ],
  ])
  const navigationURL = 'http://localhost:3000/next'
  const navigate = { type: 'navigate', tabID: initialInventory.focusedTabID, url: navigationURL }
  for (const input of [
    command({ ...navigate, tabID: tab.id }, { generation: 1 }),
    command(navigate, { generation: 0 }),
    command({ ...navigate, url: undefined }, { generation: 1 }),
    command({ ...navigate, url: 'https://localhost:3000/next' }, { generation: 1 }),
    command(navigate, { generation: 1 }),
    command({ type: 'tabs.open', url: 'https://localhost:3000/next' }),
    command({ type: 'tabs.open', url: navigationURL, focus: false }),
    command({ type: 'tabs.list' }),
    command({ type: 'tabs.open', url: navigationURL }),
    command({ type: 'back', tabID: initialInventory.focusedTabID }, { generation: 1 }),
    command({ type: 'back', tabID: tab.id }, { generation: 0 }),
    command({ type: 'back', tabID: initialInventory.focusedTabID }, { generation: 2 }),
    command({ type: 'back', tabID: initialInventory.focusedTabID }, { generation: 3 }),
    command({ type: 'forward', tabID: initialInventory.focusedTabID }, { generation: 2 }),
    command({ type: 'forward', tabID: tab.id }, { generation: 0 }),
    command({ type: 'forward', tabID: initialInventory.focusedTabID }, { generation: 3 }),
    command(
      { type: 'snapshot', tabID: initialInventory.focusedTabID, frameID: 'main', maxLines: 1 },
      { generation: 4 },
    ),
    command({ type: 'snapshot', tabID: initialInventory.focusedTabID }, { generation: 3 }),
    command({ type: 'snapshot', tabID: tab.id }, { generation: 0 }),
    ...[
      { frameID: 'child' },
      { ref: 'e1' },
      { depth: 2 },
      { boxes: true },
      { interactive: true },
    ].map((options) =>
      command(
        { type: 'snapshot', tabID: initialInventory.focusedTabID, ...options },
        { generation: 4 },
      ),
    ),
    command(
      { type: 'find', tabID: initialInventory.focusedTabID, text: 'PAGE' },
      { generation: 4 },
    ),
    command({ type: 'find', tabID: initialInventory.focusedTabID }, { generation: 4 }),
    command(
      { type: 'find', tabID: initialInventory.focusedTabID, text: 'x', interactive: true },
      { generation: 4 },
    ),
  ])
    commands.set(randomUUID(), input)
  const cancelled = randomUUID()
  const detached = randomUUID()
  const type = 'rpc.experimental.browser.control'
  const ids = [...commands.keys(), cancelled, detached][Symbol.iterator]()
  let advance: () => void
  const server = createServer((req, res) => {
    assert.equal(req.url, `/api/event?types=${type}`)
    assert.equal(req.headers.authorization, 'Basic test')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\r\n\r\n`)
    emit({ type: 'server.connected' })
    const control = (
      requestID: string,
      directory = '/test',
      connectionID = binding.connectionID,
      action = 'command',
    ) => emit({ type, location: { directory }, data: { type: action, requestID, connectionID } })
    control(randomUUID(), '/other')
    control(randomUUID(), '/test', randomUUID())
    control(randomUUID(), '/test', binding.connectionID, 'cancel')
    advance = () => {
      const next = ids.next()
      if (next.done) res.end()
      else control(next.value)
    }
    advance()
  })
  t.after(() => {
    server.close()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  let ready = false
  const fetched: string[] = []
  const outcomes: unknown[] = []
  await assert.rejects(
    followBrowserControl(
      `http://127.0.0.1:${addr.port}`,
      'Basic test',
      '/test',
      binding,
      async (method, input) => {
        const { requestID, sessionID, connectionID, outcome } = input as typeof binding & {
          requestID: string
          outcome?: unknown
        }
        assert.deepEqual({ sessionID, connectionID }, binding)
        if (method === 'command') {
          fetched.push(requestID)
          if (requestID === cancelled) {
            advance()
            return new Response(null, { status: 400 })
          }
          if (requestID === detached) {
            ready = false
            setImmediate(advance)
            return Response.json({
              output: command(
                { type: 'tabs.focus', tabID: tab.id },
                { generation: tab.generation },
              ),
            })
          }
          assert(commands.has(requestID))
          return Response.json({ output: commands.get(requestID) })
        }
        assert.equal(method, 'result')
        outcomes.push(outcome)
        advance()
        return new Response(null, { status: 204 })
      },
      () => {
        ready = true
      },
      () => ready,
      new AbortController().signal,
      {
        inventory: tabs.inventory,
        snapshot: tabs.snapshot,
        request: tabs.request,
        controls: tabs.controls,
        link: tabs.link,
        keyFocus: () => assert.fail('Unexpected key focus'),
        focused: tabs.focused,
        target: tabs.target,
        control: tabs.control,
        edit: tabs.edit,
        focusRef: tabs.focusRef,
        changed: () => {},
        file: tabs.file,
        showFile: () => assert.fail('Unexpected file'),
        navigateFile: () => assert.fail('Unexpected file'),
        loading: () => false,
        scroll: () => assert.fail('Unexpected scroll'),
        stop: () => assert.fail('Unexpected stop'),
        async travel(id, direction) {
          tabs.travel(id, direction)
          return tabs.inventory().tabs.find((candidate) => candidate.id === id)
        },
        async change(action, id) {
          if (action === 'tabs.close') tabs.close(id)
          else {
            if (id === initialInventory.focusedTabID) return
            focused.push(id)
            tabs.select(id)
          }
          return tabs.inventory()
        },
        async open(url, focus) {
          if (url !== navigationURL) return
          const id = tabs.open(describePreview(new URL(url), 200, 'text/plain', 'Opened'), {
            focus,
          })
          return tabs.inventory().tabs.find((candidate) => candidate.id === id)
        },
        async navigate(id, url) {
          if (url !== navigationURL) return
          tabs.navigate(id, describePreview(new URL(url), 200, 'text/plain', 'New page'), {
            focus: false,
          })
          return tabs.inventory().tabs.find((candidate) => candidate.id === id)
        },
        async reload(id) {
          const savedURL = tabs.url(id)
          assert(savedURL)
          tabs.navigate(id, describePreview(new URL(savedURL), 200, 'text/plain', 'Reloaded'), {
            focus: false,
            replace: true,
          })
          return tabs.inventory().tabs.find((candidate) => candidate.id === id)
        },
      },
    ),
    /control disconnected/,
  )
  assert.deepEqual(fetched, [...commands.keys(), cancelled, detached])
  assert.deepEqual(outcomes[0], {
    type: 'success',
    result: { value: initialInventory, files: [] },
  })
  assert.deepEqual(outcomes[1], {
    type: 'success',
    result: { value: { tab, frames: [{ id: 'main', url, name: '' }] }, files: [] },
  })
  assert.deepEqual(
    outcomes.slice(2, 9).map((value) => (value as { code: string }).code),
    [
      'tab_unavailable',
      'document_changed',
      'document_changed',
      'unsupported',
      'unsupported',
      'unsupported',
      'unsupported',
    ],
  )
  assert.deepEqual(outcomes[9], {
    type: 'success',
    result: { value: { tab, dialog: null }, files: [] },
  })
  assert.deepEqual(outcomes.slice(10, 14), [
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    ...Array.from({ length: 2 }, () => ({
      type: 'failure',
      code: 'unsupported',
      message: 'OSB browser preview only supports reading dialog state.',
    })),
  ])
  assert.deepEqual(outcomes.slice(14, 17), [
    { type: 'success', result: { value: { tab, files: [] }, files: [] } },
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    {
      type: 'failure',
      code: 'operation_failed',
      message:
        'No file has this ID in the preview tab. Preview tabs keep no downloads or captures; browser.files.list lists none.',
    },
  ])
  assert.deepEqual(outcomes.slice(17, 20), [
    {
      type: 'success',
      result: { value: { tab, messages: [], truncated: false, dropped: 0 }, files: [] },
    },
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
  ])
  assert.deepEqual(outcomes.slice(20, 24), [
    {
      type: 'success',
      result: { value: { tab, requests: [], truncated: false, dropped: 0 }, files: [] },
    },
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
    {
      type: 'failure',
      code: 'operation_failed',
      message:
        'No retained request has this ID in the preview tab. Call browser.network.list for current IDs.',
    },
  ])
  assert.deepEqual(outcomes.slice(24, 28), [
    { type: 'success', result: { value: tab, files: [] } },
    {
      type: 'failure',
      code: 'operation_failed',
      message: 'The preview tab could not be selected.',
    },
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
  ])
  const remaining = {
    tabs: initialInventory.tabs.slice(1),
    focusedTabID: initialInventory.focusedTabID,
  }
  assert.deepEqual(outcomes.slice(28, 32), [
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
    { type: 'success', result: { value: remaining, files: [] } },
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
  ])
  const refreshed = { ...remaining.tabs[0], generation: 1 }
  assert.deepEqual(outcomes.slice(32, 35), [
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    { type: 'success', result: { value: refreshed, files: [] } },
  ])
  const navigated = {
    ...refreshed,
    url: navigationURL,
    title: 'localhost:3000/next',
    generation: 2,
    canGoBack: true,
  }
  assert.deepEqual(outcomes.slice(35, 40), [
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    {
      type: 'failure',
      code: 'unsupported',
      message: 'Preview navigation requires a loopback HTTP URL.',
    },
    {
      type: 'failure',
      code: 'navigation_failed',
      message: 'Could not navigate the preview. Use an allowed loopback HTTP URL.',
    },
    { type: 'success', result: { value: navigated, files: [] } },
  ])
  assert.deepEqual(focused, [tab.id])
  const state = tabs.inventory()
  const [existing, background, foreground] = state.tabs
  const restored = { ...refreshed, generation: 3, canGoForward: true }
  const forwarded = { ...navigated, generation: 4 }
  assert.deepEqual(existing, forwarded)
  assert.deepEqual(outcomes.slice(40, 44), [
    {
      type: 'failure',
      code: 'navigation_failed',
      message:
        'Could not open the preview. Use an allowed loopback HTTP URL and make sure a tab slot is available.',
    },
    { type: 'success', result: { value: background, files: [] } },
    {
      type: 'success',
      result: { value: { tabs: [navigated, background], focusedTabID: existing.id }, files: [] },
    },
    { type: 'success', result: { value: foreground, files: [] } },
  ])
  assert.deepEqual(outcomes.slice(44, 48), [
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
    { type: 'success', result: { value: restored, files: [] } },
    { type: 'success', result: { value: restored, files: [] } },
  ])
  assert.deepEqual(outcomes.slice(48, 51), [
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
    { type: 'success', result: { value: forwarded, files: [] } },
  ])
  assert.deepEqual(outcomes.slice(59), [
    {
      type: 'success',
      result: { value: { tab: forwarded, content: 'page', truncated: false }, files: [] },
    },
    { type: 'failure', code: 'operation_failed', message: 'A literal search query is required.' },
    // A plain-text page has no links, so an interactive search finds nothing.
    {
      type: 'success',
      result: { value: { tab: forwarded, content: '', truncated: false }, files: [] },
    },
  ])
  assert.deepEqual(outcomes.slice(51, 59), [
    {
      type: 'success',
      result: { value: { tab: forwarded, content: 'New page', truncated: false }, files: [] },
    },
    {
      type: 'failure',
      code: 'document_changed',
      message: 'The preview changed before this command ran.',
    },
    {
      type: 'failure',
      code: 'tab_unavailable',
      message: 'The preview tab is not open in this attachment.',
    },
    ...Array.from({ length: 4 }, () => ({
      type: 'failure',
      code: 'unsupported',
      message: 'Preview snapshots only support saved main-document text and its links.',
    })),
    {
      type: 'success',
      result: { value: { tab: forwarded, content: '', truncated: false }, files: [] },
    },
  ])
  assert.equal(state.tabs.length, 3)
  assert.equal(state.focusedTabID, foreground.id)
  assert.notEqual(background.id, foreground.id)
})

test(
  'stop interrupts a pending native navigation without waiting for the fetch',
  { timeout: 5000 },
  async (t) => {
    const binding = { sessionID: 'ses_test', connectionID: randomUUID() }
    const tabs = browserTabs()
    const url = new URL('http://localhost:3000/preview')
    const id = tabs.open(describePreview(url, 200, 'text/plain', 'Completed'))
    const [tab] = tabs.inventory().tabs
    const navID = randomUUID(),
      stopID = randomUUID()
    const cancelled = new AbortController()
    const controlSignal = new AbortController()
    let emitStop: () => void
    let end: () => void
    const results = new Map<string, unknown>()
    const type = 'rpc.experimental.browser.control'
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`)
      const command = (requestID: string) =>
        emit({
          type,
          location: { directory: '/test' },
          data: { type: 'command', connectionID: binding.connectionID, requestID },
        })
      emitStop = () => {
        command(stopID)
      }
      end = () => {
        res.end()
      }
      emit({ type: 'server.connected' })
      command(navID)
    })
    t.after(() => {
      controlSignal.abort()
      server.closeAllConnections()
      server.close()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address && typeof address !== 'string')
    await assert.rejects(
      followBrowserControl(
        `http://127.0.0.1:${address.port}`,
        'Basic test',
        '/test',
        binding,
        async (method, input) => {
          const { requestID, outcome } = input as { requestID: string; outcome?: unknown }
          if (method === 'command')
            return Response.json({
              output: {
                action:
                  requestID === navID
                    ? { type: 'navigate', tabID: id, url: url.href }
                    : { type: 'stop', tabID: id },
                generation: 0,
                files: [],
              },
            })
          assert.equal(method, 'result')
          results.set(requestID, outcome)
          if (results.size === 2) end()
          return new Response(null, { status: 204 })
        },
        () => {},
        () => true,
        controlSignal.signal,
        {
          inventory: tabs.inventory,
          snapshot: tabs.snapshot,
          request: tabs.request,
          controls: tabs.controls,
          link: tabs.link,
          keyFocus: () => assert.fail('Unexpected key focus'),
          focused: tabs.focused,
          target: tabs.target,
          control: tabs.control,
          edit: tabs.edit,
          focusRef: tabs.focusRef,
          changed: () => {},
          file: tabs.file,
          showFile: () => assert.fail('Unexpected file'),
          navigateFile: () => assert.fail('Unexpected file'),
          loading: () => true,
          scroll: () => assert.fail('Unexpected scroll'),
          async travel() {
            assert.fail('Unexpected history traversal')
          },
          async change() {
            assert.fail('Unexpected tab mutation')
          },
          async open() {
            assert.fail('Unexpected open')
          },
          async reload() {
            assert.fail('Unexpected reload')
          },
          async navigate(tabID) {
            assert.equal(tabID, id)
            emitStop()
            await new Promise<void>((resolve) => {
              cancelled.signal.addEventListener('abort', () => resolve(), { once: true })
              controlSignal.signal.addEventListener('abort', () => resolve(), { once: true })
            })
            return undefined
          },
          stop(tabID) {
            assert.equal(tabID, id)
            cancelled.abort()
          },
        },
      ),
      /control disconnected/,
    )
    assert.deepEqual(results.get(stopID), { type: 'success', result: { value: tab, files: [] } })
    assert.equal((results.get(navID) as { code: string }).code, 'navigation_failed')
    assert.deepEqual(tabs.inventory(), { tabs: [tab], focusedTabID: id })
  },
)

test(
  'wait observes saved preview text, address and load state without blocking navigation',
  { timeout: 10000 },
  async (t) => {
    const binding = { sessionID: 'ses_test', connectionID: randomUUID() }
    const tabs = browserTabs()
    const url = new URL('http://localhost:3000/preview')
    const next = 'http://localhost:3000/next'
    const id = tabs.open(describePreview(url, 200, 'text/plain', 'Saving'))
    const wait = (options: Record<string, unknown>) => ({
      action: { type: 'wait', tabID: id, timeoutMs: 3000, ...options },
      generation: 0,
      files: [],
    })
    const requests = {
      text: wait({ condition: 'text', text: 'saved   CHANGES' }),
      navigate: { action: { type: 'navigate', tabID: id, url: next }, generation: 0, files: [] },
      url: wait({ condition: 'url', url: '*/next' }),
      unmet: wait({ condition: 'text', text: 'never', timeoutMs: 150 }),
      gone: wait({ condition: 'textGone', text: 'absent' }),
      delay: wait({ condition: 'delay', timeoutMs: 120 }),
      element: wait({ condition: 'element' }),
      frame: wait({ condition: 'load', frameID: 'child' }),
      empty: wait({ condition: 'text' }),
      load: wait({ condition: 'load' }),
      cancelled: wait({ condition: 'text', text: 'never' }),
    }
    const ids = new Map<string, string>(Object.keys(requests).map((name) => [randomUUID(), name]))
    const cancelled = [...ids].find(([, name]) => name === 'cancelled')![0]
    const results = new Map<string, unknown>()
    const finished = new Map<string, number>()
    const started = Date.now()
    let navigating = false
    let end: () => void
    const type = 'rpc.experimental.browser.control'
    const controlSignal = new AbortController()
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`)
      end = () => res.end()
      emit({ type: 'server.connected' })
      for (const requestID of ids.keys())
        emit({
          type,
          location: { directory: '/test' },
          data: { type: 'command', connectionID: binding.connectionID, requestID },
        })
      emit({
        type,
        location: { directory: '/test' },
        data: { type: 'cancel', connectionID: binding.connectionID, requestID: cancelled },
      })
    })
    t.after(() => {
      controlSignal.abort()
      server.closeAllConnections()
      server.close()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address && typeof address !== 'string')
    await assert.rejects(
      followBrowserControl(
        `http://127.0.0.1:${address.port}`,
        'Basic test',
        '/test',
        binding,
        async (method, input) => {
          const { requestID, outcome } = input as { requestID: string; outcome?: unknown }
          const name = ids.get(requestID)!
          if (method === 'command')
            return Response.json({ output: requests[name as keyof typeof requests] })
          results.set(name, outcome)
          finished.set(name, Date.now() - started)
          if (results.size === ids.size - 1) setTimeout(() => end(), 50)
          return new Response(null, { status: 204 })
        },
        () => {},
        () => true,
        controlSignal.signal,
        {
          inventory: tabs.inventory,
          snapshot: tabs.snapshot,
          request: tabs.request,
          controls: tabs.controls,
          link: tabs.link,
          keyFocus: () => assert.fail('Unexpected key focus'),
          focused: tabs.focused,
          target: tabs.target,
          control: tabs.control,
          edit: tabs.edit,
          focusRef: tabs.focusRef,
          changed: () => {},
          file: tabs.file,
          showFile: () => assert.fail('Unexpected file'),
          navigateFile: () => assert.fail('Unexpected file'),
          loading: (tabID) => navigating && tabID === id,
          scroll: () => assert.fail('Unexpected scroll'),
          stop: () => assert.fail('Unexpected stop'),
          async travel() {
            assert.fail('Unexpected history traversal')
          },
          async change() {
            assert.fail('Unexpected tab mutation')
          },
          async open() {
            assert.fail('Unexpected open')
          },
          async reload() {
            assert.fail('Unexpected reload')
          },
          async navigate(tabID, target) {
            navigating = true
            await new Promise((resolve) => setTimeout(resolve, 300))
            tabs.navigate(
              tabID,
              describePreview(new URL(target), 200, 'text/html', '<p>Saved\n  changes</p>'),
              { focus: false },
            )
            navigating = false
            return tabs.inventory().tabs.find((tab) => tab.id === tabID)
          },
        },
      ),
      /control disconnected/,
    )
    const [after] = tabs.inventory().tabs
    assert.equal(after.generation, 1)
    const done = { type: 'success', result: { value: after, files: [] } }
    assert.deepEqual(results.get('navigate'), done)
    assert.deepEqual(results.get('text'), done)
    assert.deepEqual(results.get('url'), done)
    assert.deepEqual(results.get('load'), done)
    // The waits finished only after the navigation they were waiting for.
    for (const name of ['text', 'url', 'load'])
      assert(finished.get(name)! >= finished.get('navigate')!, `${name} waited for navigation`)
    assert.deepEqual(results.get('unmet'), {
      type: 'failure',
      code: 'condition_unmet',
      message: 'Text "never" was not in the saved preview within 150 ms.',
    })
    assert.equal((results.get('gone') as { type: string }).type, 'success')
    assert.equal((results.get('delay') as { type: string }).type, 'success')
    assert(finished.get('delay')! >= 100, 'delay paused')
    assert.deepEqual(results.get('element'), {
      type: 'failure',
      code: 'unsupported',
      message: 'Preview waits support load, text, textGone, url and delay.',
    })
    assert.deepEqual(results.get('frame'), {
      type: 'failure',
      code: 'unsupported',
      message: 'Preview waits only support the main document.',
    })
    assert.deepEqual(results.get('empty'), {
      type: 'failure',
      code: 'operation_failed',
      message: 'A wait for text requires the text to look for.',
    })
    assert.equal(results.has('cancelled'), false)
  },
)

test('network list and get report only the request that loaded the current saved page', async (t) => {
  const binding = { sessionID: 'ses_test', connectionID: randomUUID() }
  const tabs = browserTabs()
  const capture = (url: string, id: string, text: string) => ({
    id,
    url,
    method: 'GET' as const,
    resourceType: 'document' as const,
    timestampMs: 1000,
    statusCode: 404,
    durationMs: 12,
    requestHeaders: [{ name: 'Accept', value: 'text/html' }],
    responseHeaders: [
      { name: 'Content-Type', value: 'text/html' },
      { name: 'Set-Cookie', value: '[redacted]' },
    ],
    headersTruncated: false,
    body: { state: 'text' as const, text, truncated: false },
  })
  const first = 'http://localhost:3000/first'
  const second = 'http://localhost:3000/second'
  const id = tabs.open({
    ...describePreview(new URL(first), 404, 'text/html', '<p>First</p>'),
    request: capture(first, 'req_first', '<p>First</p>'),
  })
  tabs.navigate(id, {
    ...describePreview(new URL(second), 404, 'text/html', '<p>Second body</p>'),
    request: capture(second, 'req_second', '<p>Second body</p>'),
  })
  const sibling = tabs.open(describePreview(new URL(first), 200, 'text/plain', 'No capture'))
  const tab = tabs.inventory().tabs.find((candidate) => candidate.id === id)!
  const summary = {
    id: 'req_second',
    url: second,
    method: 'GET',
    resourceType: 'document',
    timestampMs: 1000,
    statusCode: 404,
    state: 'completed',
    durationMs: 12,
  }
  const command = (action: Record<string, unknown>) => ({
    action: { tabID: id, ...action },
    generation: tab.generation,
    files: [],
  })
  const requests = [
    command({ type: 'network.list' }),
    command({ type: 'network.list', urlContains: '/first' }),
    command({ type: 'network.list', resourceType: 'xhr' }),
    command({ type: 'network.get', id: 'req_second' }),
    command({ type: 'network.get', id: 'req_second', includeResponseBody: true, maxBodyChars: 6 }),
    command({ type: 'network.get', id: 'req_second', includeBody: true }),
    command({ type: 'network.get', id: 'req_first', includeBody: true }),
    { action: { type: 'network.list', tabID: sibling }, generation: 0, files: [] },
  ]
  const ids: string[] = requests.map(() => randomUUID())
  const outcomes = new Map<string, unknown>()
  const type = 'rpc.experimental.browser.control'
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ type: 'server.connected' })}\n\n`)
    for (const requestID of ids)
      res.write(
        `data: ${JSON.stringify({
          type,
          location: { directory: '/test' },
          data: { type: 'command', connectionID: binding.connectionID, requestID },
        })}\n\n`,
      )
    res.end()
  })
  t.after(() => server.close())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  const unexpected = async () => assert.fail('Unexpected tab change')
  await assert.rejects(
    followBrowserControl(
      `http://127.0.0.1:${address.port}`,
      'Basic test',
      '/test',
      binding,
      async (method, input) => {
        const { requestID, outcome } = input as { requestID: string; outcome?: unknown }
        if (method === 'command') return Response.json({ output: requests[ids.indexOf(requestID)] })
        outcomes.set(requestID, outcome)
        return new Response(null, { status: 204 })
      },
      () => {},
      () => true,
      new AbortController().signal,
      {
        inventory: tabs.inventory,
        snapshot: tabs.snapshot,
        request: tabs.request,
        controls: tabs.controls,
        link: tabs.link,
        keyFocus: () => assert.fail('Unexpected key focus'),
        focused: tabs.focused,
        target: tabs.target,
        control: tabs.control,
        edit: tabs.edit,
        focusRef: tabs.focusRef,
        changed: () => {},
        file: tabs.file,
        showFile: () => assert.fail('Unexpected file'),
        navigateFile: () => assert.fail('Unexpected file'),
        loading: () => false,
        scroll: () => assert.fail('Unexpected scroll'),
        stop: () => assert.fail('Unexpected stop'),
        travel: unexpected,
        change: unexpected,
        open: unexpected,
        reload: unexpected,
        navigate: unexpected,
      },
    ),
    /control disconnected/,
  )
  const result = (index: number) => outcomes.get(ids[index])
  const ok = (value: unknown) => ({ type: 'success', result: { value, files: [] } })
  const list = (requests: unknown[]) => ok({ tab, requests, truncated: false, dropped: 0 })
  assert.deepEqual(result(0), list([summary]))
  assert.deepEqual(result(1), list([]))
  assert.deepEqual(result(2), list([]))
  const detail = {
    tab,
    request: summary,
    requestHeaders: [{ name: 'Accept', value: 'text/html' }],
    responseHeaders: [
      { name: 'Content-Type', value: 'text/html' },
      { name: 'Set-Cookie', value: '[redacted]' },
    ],
    headersTruncated: false,
  }
  assert.deepEqual(
    result(3),
    ok({
      ...detail,
      requestBody: { state: 'notRequested' },
      responseBody: { state: 'notRequested' },
    }),
  )
  assert.deepEqual(
    result(4),
    ok({
      ...detail,
      requestBody: { state: 'notRequested' },
      responseBody: { state: 'text', text: '<p>Sec', truncated: true },
    }),
  )
  assert.deepEqual(
    result(5),
    ok({
      ...detail,
      requestBody: { state: 'empty' },
      responseBody: { state: 'text', text: '<p>Second body</p>', truncated: false },
    }),
  )
  // The previous page's request is not retained for the current document.
  assert.equal((result(6) as { code: string }).code, 'operation_failed')
  assert.deepEqual(result(7), {
    type: 'success',
    result: {
      value: {
        tab: tabs.inventory().tabs.find((candidate) => candidate.id === sibling),
        requests: [],
        truncated: false,
        dropped: 0,
      },
      files: [],
    },
  })
})

test('interactive snapshots list link refs that click follows and hover accepts', async (t) => {
  const binding = { sessionID: 'ses_test', connectionID: randomUUID() }
  const tabs = browserTabs()
  const base = 'http://localhost:3000'
  const page = (path: string, html: string) =>
    describePreview(new URL(path, base), 200, 'text/html', html)
  const id = tabs.open(
    page(
      '/start',
      '<p>Intro</p><a href="/next">Next  page</a><a href="/docs">Docs</a><form><a href="/x">Hidden</a></form>',
    ),
  )
  const sibling = tabs.open(page('/other', '<a href="/sibling">Sibling</a>'))
  const navigated: string[] = []
  const sequence: Record<string, unknown>[] = [
    { type: 'snapshot', interactive: true },
    { type: 'find', interactive: true, text: 'docs' },
    { type: 'hover', ref: 'e1' },
    { type: 'click', ref: 'e1', button: 'right' },
    { type: 'click', ref: 'e1', modifiers: ['Control'] },
    { type: 'click', ref: 'e9' },
    { type: 'click', ref: 'e3' },
    { type: 'click', ref: '@e1' },
    // After the click the old ref belongs to an earlier document.
    { type: 'click', ref: 'e1', generation: 1 },
    { type: 'snapshot', interactive: true, generation: 1 },
  ]
  const requests = sequence.map(({ generation = 0, ...action }) => ({
    action: { tabID: id, ...action },
    generation,
    files: [],
  }))
  const ids: string[] = requests.map(() => randomUUID())
  const outcomes = new Map<string, unknown>()
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ type: 'server.connected' })}\n\n`)
    for (const requestID of ids)
      res.write(
        `data: ${JSON.stringify({
          type: 'rpc.experimental.browser.control',
          location: { directory: '/test' },
          data: { type: 'command', connectionID: binding.connectionID, requestID },
        })}\n\n`,
      )
    res.end()
  })
  t.after(() => server.close())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  const unexpected = async () => assert.fail('Unexpected tab change')
  await assert.rejects(
    followBrowserControl(
      `http://127.0.0.1:${address.port}`,
      'Basic test',
      '/test',
      binding,
      async (method, input) => {
        const { requestID, outcome } = input as { requestID: string; outcome?: unknown }
        if (method === 'command') return Response.json({ output: requests[ids.indexOf(requestID)] })
        outcomes.set(requestID, outcome)
        return new Response(null, { status: 204 })
      },
      () => {},
      () => true,
      new AbortController().signal,
      {
        inventory: tabs.inventory,
        snapshot: tabs.snapshot,
        controls: tabs.controls,
        link: tabs.link,
        keyFocus: () => assert.fail('Unexpected key focus'),
        focused: tabs.focused,
        target: tabs.target,
        control: tabs.control,
        edit: tabs.edit,
        focusRef: tabs.focusRef,
        changed: () => {},
        file: tabs.file,
        showFile: () => assert.fail('Unexpected file'),
        navigateFile: () => assert.fail('Unexpected file'),
        request: tabs.request,
        loading: () => false,
        scroll: () => assert.fail('Unexpected scroll'),
        stop: () => assert.fail('Unexpected stop'),
        travel: unexpected,
        change: unexpected,
        open: unexpected,
        reload: unexpected,
        async navigate(tabID, url) {
          navigated.push(url)
          tabs.navigate(tabID, page(url, '<a href="/start">Back to start</a>'), { focus: false })
          return tabs.inventory().tabs.find((tab) => tab.id === tabID)
        },
      },
    ),
    /control disconnected/,
  )
  const result = (index: number) => outcomes.get(ids[index]) as Record<string, any>
  const [before] = tabs.inventory().tabs.filter((tab) => tab.id !== sibling)
  assert.equal(
    result(0).result.value.content,
    `- link "Next page" [ref=e1] (${base}/next)\n- link "Docs" [ref=e2] (${base}/docs)`,
  )
  assert.equal(result(1).result.value.content, `- link "Docs" [ref=e2] (${base}/docs)`)
  assert.equal(result(2).type, 'success')
  assert.equal(result(2).result.value.generation, 0)
  for (const index of [3, 4]) assert.equal(result(index).code, 'unsupported')
  for (const index of [5, 6]) assert.equal(result(index).code, 'operation_failed')
  assert.equal(result(7).type, 'success')
  assert.equal(result(7).result.value.url, `${base}/next`)
  assert.equal(result(8).code, 'stale_ref')
  assert.equal(result(9).result.value.content, `- link "Back to start" [ref=e3] (${base}/start)`)
  assert.deepEqual(navigated, [`${base}/next`])
  assert.equal(before.generation, 1)
  assert.equal(tabs.inventory().focusedTabID, sibling)
  // Refs belong to one tab: the sibling's own ref names its link, not the first tab's.
  assert.deepEqual(tabs.link(sibling, 'e1'), { url: `${base}/sibling`, label: 'Sibling' })
  assert.equal(tabs.link(sibling, 'e3'), 'unknown')
})

test('scroll moves the saved page without a request and returns the unchanged tab', async (t) => {
  const binding = { sessionID: 'ses_test', connectionID: randomUUID() }
  const tabs = browserTabs()
  const id = tabs.open(
    describePreview(new URL('http://localhost:3000/long'), 200, 'text/plain', 'a\n'.repeat(40)),
  )
  const tab = tabs.inventory().tabs[0]
  const scrolled: number[] = []
  const requests = [
    { action: { type: 'scroll', tabID: id, deltaY: 300 }, generation: 0, files: [] },
    { action: { type: 'scroll', tabID: id, deltaY: -100, deltaX: 50 }, generation: 0, files: [] },
    { action: { type: 'scroll', tabID: id, deltaY: 1.5 }, generation: 0, files: [] },
    { action: { type: 'scroll', tabID: id, deltaY: 20_000 }, generation: 0, files: [] },
    { action: { type: 'scroll', tabID: id }, generation: 0, files: [] },
    { action: { type: 'scroll', tabID: id, deltaY: 10 }, generation: 1, files: [] },
    {
      action: { type: 'scroll', tabID: `tab_${randomUUID()}`, deltaY: 10 },
      generation: 0,
      files: [],
    },
  ]
  const ids: string[] = requests.map(() => randomUUID())
  const outcomes = new Map<string, unknown>()
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ type: 'server.connected' })}\n\n`)
    for (const requestID of ids)
      res.write(
        `data: ${JSON.stringify({
          type: 'rpc.experimental.browser.control',
          location: { directory: '/test' },
          data: { type: 'command', connectionID: binding.connectionID, requestID },
        })}\n\n`,
      )
    res.end()
  })
  t.after(() => server.close())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  const unexpected = async () => assert.fail('Unexpected tab change')
  await assert.rejects(
    followBrowserControl(
      `http://127.0.0.1:${address.port}`,
      'Basic test',
      '/test',
      binding,
      async (method, input) => {
        const { requestID, outcome } = input as { requestID: string; outcome?: unknown }
        if (method === 'command') return Response.json({ output: requests[ids.indexOf(requestID)] })
        outcomes.set(requestID, outcome)
        return new Response(null, { status: 204 })
      },
      () => {},
      () => true,
      new AbortController().signal,
      {
        inventory: tabs.inventory,
        snapshot: tabs.snapshot,
        controls: tabs.controls,
        link: tabs.link,
        keyFocus: () => assert.fail('Unexpected key focus'),
        focused: tabs.focused,
        target: tabs.target,
        control: tabs.control,
        edit: tabs.edit,
        focusRef: tabs.focusRef,
        changed: () => {},
        file: tabs.file,
        showFile: () => assert.fail('Unexpected file'),
        navigateFile: () => assert.fail('Unexpected file'),
        request: tabs.request,
        loading: () => false,
        scroll(tabID, deltaY) {
          const y = tabs.scroll(tabID, deltaY)
          if (y === undefined) return false
          scrolled.push(y)
          return true
        },
        stop: () => assert.fail('Unexpected stop'),
        travel: unexpected,
        change: unexpected,
        open: unexpected,
        reload: unexpected,
        navigate: unexpected,
      },
    ),
    /control disconnected/,
  )
  const result = (index: number) => outcomes.get(ids[index]) as Record<string, any>
  assert.deepEqual(result(0), { type: 'success', result: { value: tab, files: [] } })
  assert.deepEqual(result(1), { type: 'success', result: { value: tab, files: [] } })
  for (const index of [2, 3, 4]) assert.equal(result(index).code, 'operation_failed')
  assert.equal(result(5).code, 'document_changed')
  assert.equal(result(6).code, 'tab_unavailable')
  // 40 lines of 16 px: 300, then 200. Rejected calls never scrolled.
  assert.deepEqual(scrolled, [300, 200])
  assert.deepEqual(tabs.inventory().tabs[0], tab)
})

test('press moves link focus with Tab, follows it with Enter and scrolls with page keys', async (t) => {
  const binding = { sessionID: 'ses_test', connectionID: randomUUID() }
  const tabs = browserTabs()
  const base = 'http://localhost:3000'
  const page = (path: string, html: string) =>
    describePreview(new URL(path, base), 200, 'text/html', html)
  const id = tabs.open(
    page('/start', `<p>${'word '.repeat(400)}</p><a href="/one">One</a><a href="/two">Two</a>`),
  )
  const navigated: string[] = []
  const scrolled: number[] = []
  const keys = [
    'Enter',
    'Tab',
    'Tab',
    'Shift+Tab',
    'PageDown',
    'End',
    'ArrowUp',
    'Home',
    'a',
    'Control+A',
    'Escape',
    'Enter',
  ]
  const requests = keys.map((key) => ({
    action: { type: 'press', tabID: id, key },
    generation: 0,
    files: [],
  }))
  const ids: string[] = requests.map(() => randomUUID())
  const outcomes = new Map<string, unknown>()
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ type: 'server.connected' })}\n\n`)
    for (const requestID of ids)
      res.write(
        `data: ${JSON.stringify({
          type: 'rpc.experimental.browser.control',
          location: { directory: '/test' },
          data: { type: 'command', connectionID: binding.connectionID, requestID },
        })}\n\n`,
      )
    res.end()
  })
  t.after(() => server.close())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  const unexpected = async () => assert.fail('Unexpected tab change')
  const focusTrail: (string | null)[] = []
  await assert.rejects(
    followBrowserControl(
      `http://127.0.0.1:${address.port}`,
      'Basic test',
      '/test',
      binding,
      async (method, input) => {
        const { requestID, outcome } = input as { requestID: string; outcome?: unknown }
        if (method === 'command') return Response.json({ output: requests[ids.indexOf(requestID)] })
        outcomes.set(requestID, outcome)
        return new Response(null, { status: 204 })
      },
      () => {},
      () => true,
      new AbortController().signal,
      {
        inventory: tabs.inventory,
        snapshot: tabs.snapshot,
        controls: tabs.controls,
        link: tabs.link,
        keyFocus(tabID, step) {
          const next = tabs.moveFocus(tabID, step)
          if (next === undefined) return false
          focusTrail.push(next)
          return true
        },
        focused: tabs.focused,
        target: tabs.target,
        control: tabs.control,
        edit: tabs.edit,
        focusRef: tabs.focusRef,
        changed: () => {},
        file: tabs.file,
        showFile: () => assert.fail('Unexpected file'),
        navigateFile: () => assert.fail('Unexpected file'),
        request: tabs.request,
        loading: () => false,
        scroll(tabID, deltaY) {
          const y = tabs.scroll(tabID, deltaY)
          if (y === undefined) return false
          scrolled.push(y)
          return true
        },
        stop: () => assert.fail('Unexpected stop'),
        travel: unexpected,
        change: unexpected,
        open: unexpected,
        reload: unexpected,
        async navigate(tabID, url) {
          navigated.push(url)
          tabs.navigate(tabID, page(url, '<p>Arrived</p>'), { focus: false })
          return tabs.inventory().tabs.find((tab) => tab.id === tabID)
        },
      },
    ),
    /control disconnected/,
  )
  const result = (index: number) => outcomes.get(ids[index]) as Record<string, any>
  // Enter before any focus does nothing; Tab, Tab, Shift+Tab ends on the first link.
  assert.equal(result(0).type, 'success')
  assert.deepEqual(focusTrail, ['e1', 'e2', 'e1'])
  // The saved text (400 words plus the link labels, 2,007 characters) wraps to 26 lines,
  // plus 2 link lines: 448 px.
  assert.deepEqual(scrolled, [400, 448, 408, 0])
  for (const index of [8, 9, 10]) assert.equal(result(index).code, 'unsupported')
  assert.deepEqual(navigated, [`${base}/one`])
  assert.equal(result(11).result.value.url, `${base}/one`)
  assert.equal(result(11).result.value.generation, 1)
})

test('path forms show workspace files: pages in tabs, other files in the file panel', async (t) => {
  const binding = { sessionID: 'ses_test', connectionID: randomUUID() }
  const tabs = browserTabs()
  const base = 'http://localhost:3000'
  const id = tabs.open(describePreview(new URL('/start', base), 200, 'text/html', '<p>Start</p>'))
  const workspace = (path: string) => `workspace://ses_test/${path}`
  const filePage = (path: string) => ({
    ...describePreview(
      new URL(workspace(path)),
      200,
      'text/html',
      '<title>Report</title><img src="x.png">',
    ),
    file: {
      path,
      scope: 'report',
      authorized: true,
      source: '<!DOCTYPE html><html lang="en"><title>Report</title><img src="x.png"></html>',
      truncated: false,
    },
  })
  const shownFiles: string[] = []
  const moved: string[] = []
  const actions = [
    { type: 'preview', path: 'report/index.html' },
    { type: 'preview', path: 'docs/chart.png' },
    { type: 'preview', path: '../escape.html' },
    { type: 'navigate.path', tabID: id, path: 'report/next.html' },
    { type: 'navigate.path', tabID: id, path: 'report/data.csv' },
    { type: 'lighthouse', tabID: id },
  ]
  const generations = [undefined, undefined, undefined, 0, 1, 1]
  const requests = actions.map((action, index) => ({
    action,
    ...(generations[index] === undefined ? {} : { generation: generations[index] }),
    files: [],
  }))
  const ids: string[] = requests.map(() => randomUUID())
  const outcomes = new Map<string, unknown>()
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ type: 'server.connected' })}\n\n`)
    for (const requestID of ids)
      res.write(
        `data: ${JSON.stringify({
          type: 'rpc.experimental.browser.control',
          location: { directory: '/test' },
          data: { type: 'command', connectionID: binding.connectionID, requestID },
        })}\n\n`,
      )
    res.end()
  })
  t.after(() => server.close())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  const unexpected = async () => assert.fail('Unexpected tab change')
  await assert.rejects(
    followBrowserControl(
      `http://127.0.0.1:${address.port}`,
      'Basic test',
      '/test',
      binding,
      async (method, input) => {
        const { requestID, outcome } = input as { requestID: string; outcome?: unknown }
        if (method === 'command') return Response.json({ output: requests[ids.indexOf(requestID)] })
        outcomes.set(requestID, outcome)
        return new Response(null, { status: 204 })
      },
      () => {},
      () => true,
      new AbortController().signal,
      {
        inventory: tabs.inventory,
        snapshot: tabs.snapshot,
        controls: tabs.controls,
        link: tabs.link,
        keyFocus: () => assert.fail('Unexpected key focus'),
        focused: tabs.focused,
        target: tabs.target,
        control: tabs.control,
        edit: tabs.edit,
        focusRef: tabs.focusRef,
        changed: () => {},
        file: tabs.file,
        async showFile(path) {
          if (!path.endsWith('.html')) {
            shownFiles.push(path)
            return { path }
          }
          const tabID = tabs.open(filePage(path))
          const tab = tabs.inventory().tabs.find((item) => item.id === tabID)!
          return { path, tabID, url: tab.url, tab }
        },
        async navigateFile(tabID, path) {
          moved.push(path)
          tabs.navigate(tabID, filePage(path))
          return tabs.inventory().tabs.find((tab) => tab.id === tabID)
        },
        request: tabs.request,
        loading: () => false,
        scroll: () => assert.fail('Unexpected scroll'),
        stop: () => assert.fail('Unexpected stop'),
        travel: unexpected,
        change: unexpected,
        open: unexpected,
        reload: unexpected,
        navigate: unexpected,
      },
    ),
    /control disconnected/,
  )
  const result = (index: number) => outcomes.get(ids[index]) as Record<string, any>
  const opened = result(0).result.value
  assert.equal(opened.path, 'report/index.html')
  assert.equal(opened.url, workspace('report/index.html'))
  assert.deepEqual(
    opened.tab,
    tabs.inventory().tabs.find((tab) => tab.id === opened.tabID),
  )
  assert.deepEqual(result(1).result.value, { path: 'docs/chart.png' })
  assert.deepEqual(shownFiles, ['docs/chart.png'])
  assert.equal(result(2).code, 'preview_unavailable')
  const navigated = result(3).result.value
  assert.equal(navigated.tabID, id)
  assert.equal(navigated.url, workspace('report/next.html'))
  assert.equal(navigated.tab.generation, 1)
  // Only HTML files replace a page; the CSV never reached the attachment.
  assert.equal(result(4).code, 'preview_unavailable')
  assert.deepEqual(moved, ['report/next.html'])
  // A workspace page has no HTTP request, so the audit reads the file's source.
  const audit = result(5).result.value
  assert.deepEqual(
    audit.failures.map((failure: { id: string }) => failure.id),
    ['image-alt', 'meta-description', 'charset', 'viewport'],
  )
})

test('fill, select, check, fill_form, control clicks and typed keys edit the preview form only', async (t) => {
  const binding = { sessionID: 'ses_test', connectionID: randomUUID() }
  const tabs = browserTabs()
  const base = 'http://localhost:3000'
  const id = tabs.open(
    describePreview(
      new URL('/form', base),
      200,
      'text/html',
      `<form><input aria-label="Name"><select aria-label="Plan"><option value="a">A</option>
       <option value="b">B</option></select><input type="checkbox" aria-label="Terms">
       <button type="reset">Clear</button><button>Send</button></form><a href="/next">Next</a>`,
    ),
  )
  // Refs: e1 Name, e2 Plan, e3 Terms, e4 Clear, e5 Send, e6 Next.
  const sequence: Record<string, unknown>[] = [
    { type: 'fill', ref: 'e1', text: 'Ada' },
    { type: 'select', ref: 'e2', values: ['b'] },
    { type: 'check', ref: 'e3', checked: true },
    { type: 'check', ref: 'e3', checked: true },
    { type: 'fill', ref: 'e6', text: 'x' },
    { type: 'fill', ref: 'e2', text: 'x' },
    { type: 'fill', ref: 'e9', text: 'x' },
    {
      type: 'fill_form',
      fields: [
        { ref: 'e1', type: 'text', value: 'Never' },
        { ref: 'e2', type: 'select', values: ['zzz'] },
      ],
    },
    { type: 'click', ref: 'e5' },
    { type: 'click', ref: 'e3' },
    { type: 'press', key: 'Tab' },
    { type: 'press', key: 'Backspace' },
    { type: 'press', key: 'Shift+b' },
    { type: 'press', key: 'Enter' },
    { type: 'click', ref: 'e4' },
    {
      type: 'fill_form',
      fields: [
        { ref: 'e1', type: 'text', value: 'Grace' },
        { ref: 'e3', type: 'check', checked: true },
      ],
    },
    { type: 'snapshot', interactive: true },
  ]
  const requests = sequence.map((action) => ({
    action: { tabID: id, ...action },
    generation: 0,
    files: [],
  }))
  const ids: string[] = requests.map(() => randomUUID())
  const outcomes = new Map<string, unknown>()
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ type: 'server.connected' })}\n\n`)
    for (const requestID of ids)
      res.write(
        `data: ${JSON.stringify({
          type: 'rpc.experimental.browser.control',
          location: { directory: '/test' },
          data: { type: 'command', connectionID: binding.connectionID, requestID },
        })}\n\n`,
      )
    res.end()
  })
  t.after(() => server.close())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  const unexpected = async () => assert.fail('Unexpected tab change')
  let changes = 0
  await assert.rejects(
    followBrowserControl(
      `http://127.0.0.1:${address.port}`,
      'Basic test',
      '/test',
      binding,
      async (method, input) => {
        const { requestID, outcome } = input as { requestID: string; outcome?: unknown }
        if (method === 'command') return Response.json({ output: requests[ids.indexOf(requestID)] })
        outcomes.set(requestID, outcome)
        return new Response(null, { status: 204 })
      },
      () => {},
      () => true,
      new AbortController().signal,
      {
        inventory: tabs.inventory,
        snapshot: tabs.snapshot,
        controls: tabs.controls,
        link: tabs.link,
        keyFocus: (tabID, step) => tabs.moveFocus(tabID, step) !== undefined,
        focused: tabs.focused,
        target: tabs.target,
        control: tabs.control,
        edit: tabs.edit,
        focusRef: tabs.focusRef,
        changed: () => changes++,
        file: tabs.file,
        showFile: () => assert.fail('Unexpected file'),
        navigateFile: () => assert.fail('Unexpected file'),
        request: tabs.request,
        loading: () => false,
        scroll: () => assert.fail('Unexpected scroll'),
        stop: () => assert.fail('Unexpected stop'),
        travel: unexpected,
        change: unexpected,
        open: unexpected,
        reload: unexpected,
        navigate: unexpected,
      },
    ),
    /control disconnected/,
  )
  const result = (index: number) => outcomes.get(ids[index]) as Record<string, any>
  const tab = tabs.inventory().tabs[0]
  for (const index of [0, 1, 2, 3]) assert.equal(result(index).type, 'success', String(index))
  assert.match(result(4).message, /names a link, not a form control/)
  assert.match(result(5).message, /Only text fields take text/)
  assert.match(result(6).message, /No element in the preview tab has this ref/)
  assert.equal(result(7).message.startsWith('Field 2: No option has the value "zzz"'), true)
  assert.match(result(7).message, /No field changed\.$/)
  // A submit button refuses; clicking the checkbox toggles it off and focuses it.
  assert.equal(result(8).code, 'unsupported')
  assert.match(result(8).message, /never submit/)
  assert.equal(result(9).type, 'success')
  // The click focused Terms (e3), so Tab reaches Clear (e4). A button has no text to edit, so
  // Backspace and a character are refused.
  assert.equal(result(10).type, 'success')
  assert.equal(result(11).code, 'unsupported')
  assert.equal(result(12).code, 'unsupported')
  // Enter on the focused reset button resets the form.
  assert.equal(result(13).type, 'success')
  assert.equal(result(14).type, 'success')
  assert.equal(result(15).type, 'success')
  assert.equal(
    result(16).result.value.content,
    [
      '- textbox "Name" [ref=e1]: "Grace"',
      '- combobox "Plan" [ref=e2]: "A"',
      '  - option "A" [selected] (value="a")',
      '  - option "B" (value="b")',
      '- checkbox "Terms" [ref=e3] [checked]',
      '- button "Clear" [ref=e4] [focused] (resets form)',
      '- button "Send" [ref=e5] (submits form)',
      '- link "Next" [ref=e6] (http://localhost:3000/next)',
    ].join('\n'),
  )
  // Edits never change the document: same generation, no navigation.
  assert.equal(tab.generation, 0)
  assert(changes >= 6)
})
