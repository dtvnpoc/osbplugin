import assert from 'node:assert/strict'
import { test } from 'node:test'
import { browserTabs, describePreview } from './browser-tabs.js'

const origin = 'http://127.0.0.1:3000'
const first = new URL('/project/index', origin)
const htmlPage = (source: string) => describePreview(first, 200, 'text/html', source)

test('page descriptors only expose inert text and same-origin navigation', () => {
  const page = htmlPage(`
    <base href="https://example.invalid/"><title>Preview &amp; links</title>
    <p>Page content</p><script>script-body</script><iframe>frame-body</iframe>
    <form><a href="/submit">Submit</a></form>
    <a href="./next?x=1&amp;y=2#section">Open &amp; read</a>
    <a href="http://127.0.0.1:3001/path">Other port</a>
    <a href="https://example.invalid/path">External</a>
    <a href="javascript:void(0)">No script navigation</a>`)
  assert.equal(page.title, 'Preview & links')
  assert.match(page.text, /Page content/)
  assert.doesNotMatch(page.text, /script-body|frame-body|Submit/)
  assert.deepEqual(page.links, [{ url: `${origin}/project/next?x=1&y=2`, label: 'Open & read' }])
})

test('tab focus, navigation and cleanup are scoped to one attachment', () => {
  const left = browserTabs(),
    right = browserTabs()
  left.open(htmlPage('<title>First</title>'))
  const firstID = left.inventory().focusedTabID!
  left.open(htmlPage('<title>Second</title>'))
  const secondID = left.inventory().focusedTabID!
  assert.equal(right.has(firstID), false)
  assert.equal(left.url(firstID), first.href)
  assert.equal(right.url(firstID), undefined)
  left.navigate(firstID, htmlPage('<title>Navigated</title>'), { focus: false })
  assert.equal(left.inventory().focusedTabID, secondID)
  assert.deepEqual(
    left.inventory().tabs.map(({ title, generation }) => [title, generation]),
    [
      ['Navigated', 1],
      ['Second', 0],
    ],
  )
  left.close(firstID)
  assert.equal(left.inventory().focusedTabID, secondID)
  left.close(secondID)
  assert.deepEqual(left.frame(), { type: 'tabs', focusedTabID: null, tabs: [] })
})

test('bidirectional history stays bounded and navigation discards only the target forward history', () => {
  const tabs = browserTabs()
  const page = (n: number) =>
    describePreview(new URL(`/page/${n}`, origin), 200, 'text/plain', `Page ${n}`)
  const firstID = tabs.open(page(0))
  const sibling = tabs.open(page(99))
  for (let n = 1; n <= 10; n++) tabs.navigate(firstID, page(n), { focus: false })
  tabs.navigate(firstID, page(10), { focus: false, replace: true })
  assert.equal(tabs.inventory().tabs[0].generation, 11)
  for (let n = 9; n >= 2; n--) {
    assert(tabs.travel(firstID, 'back'))
    assert.equal(tabs.url(firstID), page(n).url)
  }
  assert.equal(tabs.travel(firstID, 'back'), false)
  assert.equal(tabs.travel(sibling, 'back'), false)
  assert.equal(tabs.inventory().focusedTabID, sibling)
  assert.deepEqual(
    tabs
      .inventory()
      .tabs.map(({ generation, canGoBack, canGoForward }) => [generation, canGoBack, canGoForward]),
    [
      [19, false, true],
      [0, false, false],
    ],
  )
  for (let n = 3; n <= 10; n++) {
    assert(tabs.travel(firstID, 'forward'))
    assert.equal(tabs.url(firstID), page(n).url)
  }
  assert.equal(tabs.travel(firstID, 'forward'), false)
  assert(tabs.travel(firstID, 'back'))
  tabs.navigate(firstID, page(9), { focus: false, replace: true })
  assert.equal(tabs.inventory().tabs[0].canGoForward, true)
  tabs.navigate(sibling, page(100))
  assert(tabs.travel(sibling, 'back'))
  const before = tabs.frame()
  const siblingState = tabs.inventory().tabs[1]
  tabs.navigate(firstID, page(11), { focus: false })
  assert.equal(tabs.travel(firstID, 'forward'), false)
  assert(tabs.travel(firstID, 'back'))
  assert.equal(tabs.url(firstID), page(9).url)
  assert.equal(tabs.inventory().focusedTabID, sibling)
  assert.deepEqual(tabs.inventory().tabs[1], siblingState)
  assert.deepEqual(tabs.frame().page, before.page)
  assert(tabs.travel(sibling, 'forward'))
  assert.equal(tabs.url(sibling), page(100).url)
  tabs.close(firstID)
  assert.equal(tabs.travel(firstID, 'back'), false)
  assert.equal(tabs.travel(firstID, 'forward'), false)
})

test('snapshot reads saved current text only, with line, character, and source limits', () => {
  const tabs = browserTabs()
  const id = tabs.open(htmlPage('<p>Saved body</p><script>omitted</script><form>omitted</form>'))
  const sibling = tabs.open(htmlPage('<p>Unrelated body</p>'))
  const before = tabs.inventory()
  assert.deepEqual(tabs.snapshot(id, 8192, Infinity), { content: 'Saved body', truncated: false })
  assert.deepEqual(tabs.inventory(), before)
  assert.equal(browserTabs().snapshot(id, 8192, Infinity), undefined)

  const plain = (source: string) => describePreview(first, 200, 'text/plain', source)
  tabs.navigate(id, plain('first\r\nsecond\nthird'), { focus: false })
  assert.deepEqual(tabs.snapshot(id, 8192, 2), { content: 'first\r\nsecond', truncated: true })
  tabs.navigate(id, plain('a'.repeat(999) + '\u{1f600}rest'), { focus: false })
  assert.deepEqual(tabs.snapshot(id, 1000, Infinity), { content: 'a'.repeat(999), truncated: true })
  tabs.navigate(id, plain('x'.repeat(9000)), { focus: false })
  assert.deepEqual(tabs.snapshot(id, 8192, Infinity), {
    content: 'x'.repeat(8192),
    truncated: true,
  })
  tabs.navigate(id, describePreview(first, 200, 'text/html', '<p>Partial body</p>', true), {
    focus: false,
  })
  assert.deepEqual(tabs.snapshot(id, 8192, Infinity), { content: 'Partial body', truncated: true })

  assert(tabs.travel(id, 'back'))
  assert.equal(tabs.snapshot(id, 8192, Infinity)?.content.length, 8192)
  assert.equal(tabs.inventory().focusedTabID, sibling)
  tabs.close(id)
  assert.equal(tabs.snapshot(id, 8192, Infinity), undefined)
})

test('find returns literal case-insensitive matches from saved text only', () => {
  const tabs = browserTabs()
  const id = tabs.open(htmlPage('<p>Needle a.b NEEDLE aaa needle</p><script>needle</script>'))
  const sibling = tabs.open(htmlPage('<p>needle sibling</p>'))
  const before = tabs.inventory()
  assert.deepEqual(tabs.snapshot(id, 8192, Infinity, 'needle'), {
    content: 'Needle\nNEEDLE\nneedle',
    truncated: false,
  })
  assert.deepEqual(tabs.snapshot(id, 8192, Infinity, 'a.b'), { content: 'a.b', truncated: false })
  assert.deepEqual(tabs.snapshot(id, 8192, Infinity, 'aa'), { content: 'aa', truncated: false })
  assert.deepEqual(tabs.snapshot(id, 8192, Infinity, 'missing'), { content: '', truncated: false })
  assert.deepEqual(tabs.snapshot(id, 8192, Infinity, '   '), { content: '', truncated: false })
  assert.deepEqual(tabs.snapshot(id, 8192, 1, 'needle'), { content: 'Needle', truncated: true })
  assert.deepEqual(tabs.inventory(), before)
  assert.equal(tabs.inventory().focusedTabID, sibling)
})

test('scroll is clamped to the estimated page height and kept per history entry', () => {
  const tabs = browserTabs()
  const long = describePreview(first, 200, 'text/plain', Array(30).fill('line').join('\n'))
  const id = tabs.open(long)
  const sibling = tabs.open(htmlPage('<p>short</p>'))
  // 30 lines of 16 px.
  assert.equal(tabs.scroll(id, 200), 200)
  assert.equal(tabs.scroll(id, 10_000), 480)
  assert.equal(tabs.scroll(id, -100), 380)
  assert.equal(tabs.scroll(id, -10_000), 0)
  assert.equal(tabs.scroll(id, 160), 160)
  assert.equal(tabs.scroll(sibling, 50), 16)
  tabs.navigate(id, htmlPage('<p>next</p>'), { focus: false })
  tabs.select(id)
  assert.deepEqual(tabs.frame().page?.scroll, { y: 0, max: 16 })
  assert(tabs.travel(id, 'back'))
  assert.deepEqual(tabs.frame().page?.scroll, { y: 160, max: 480 })
  // A reload replaces the page, starting at the top again.
  tabs.navigate(id, long, { focus: false, replace: true })
  assert.equal(tabs.scroll(id, 0), 160)
  tabs.navigate(id, describePreview(first, 200, 'text/plain', 'fresh'), { replace: true })
  assert.deepEqual(tabs.frame().page?.scroll, { y: 0, max: 16 })
  // Scrolling never changes the document generation or focus.
  const generation = tabs.inventory().tabs[0].generation
  tabs.select(sibling)
  tabs.scroll(id, 5)
  assert.equal(tabs.inventory().tabs[0].generation, generation)
  assert.equal(tabs.inventory().focusedTabID, sibling)
  assert.equal(tabs.scroll('tab_missing', 5), undefined)
})

test('keyboard focus moves through link refs and resets with each document', () => {
  const tabs = browserTabs()
  const id = tabs.open(htmlPage('<a href="/a">A</a><a href="/b">B</a>'))
  assert.equal(tabs.focused(id), null)
  assert.equal(tabs.moveFocus(id, 1), 'e1')
  assert.equal(tabs.controls(id, 8192, Infinity)?.content.includes('[ref=e1] [focused]'), true)
  assert.equal(tabs.frame().page?.focusedLink, 0)
  assert.equal(tabs.moveFocus(id, 1), 'e2')
  assert.deepEqual(tabs.focused(id), {
    ref: 'e2',
    target: { kind: 'link', link: { url: `${origin}/b`, label: 'B' } },
  })
  // Past the last link, focus leaves the page's links.
  assert.equal(tabs.moveFocus(id, 1), null)
  assert.equal(tabs.focused(id), null)
  assert.equal(tabs.frame().page?.focusedLink, -1)
  assert.equal(tabs.moveFocus(id, -1), 'e2')
  assert.equal(tabs.moveFocus(id, -1), 'e1')
  assert.equal(tabs.moveFocus(id, -1), null)
  assert.equal(tabs.moveFocus(id, 1), 'e1')
  tabs.navigate(id, htmlPage('<a href="/c">C</a>'), { focus: false })
  assert.equal(tabs.focused(id), null)
  assert.equal(tabs.moveFocus(id, 1), 'e3')
  const empty = tabs.open(htmlPage('<p>No links</p>'))
  assert.equal(tabs.moveFocus(empty, 1), null)
  assert.equal(tabs.moveFocus('tab_missing', 1), undefined)
})
