import assert from 'node:assert/strict'
import { test } from 'node:test'
import { auditPreview } from './browser-audit.js'
import type { PreviewRequest } from './browser-tabs.js'

const request = (
  text: string,
  { status = 200, type = 'text/html; charset=utf-8', truncated = false, robots = '' } = {},
): PreviewRequest => ({
  id: 'req_test',
  url: 'http://127.0.0.1:3000/page',
  method: 'GET',
  resourceType: 'document',
  timestampMs: 0,
  statusCode: status,
  durationMs: 1,
  requestHeaders: [],
  responseHeaders: [
    { name: 'Content-Type', value: type },
    ...(robots ? [{ name: 'X-Robots-Tag', value: robots }] : []),
  ],
  headersTruncated: false,
  body: { state: 'text', text, truncated },
})

const GOOD = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Good page</title><meta name="description" content="A described page">
<link rel="canonical" href="/page"></head><body>
<img src="/a.png" alt="Logo"><img src="/b.png" role="presentation">
<a href="/docs">Documentation</a><a href="/home" aria-label="Home"><img src="/h.png" alt=""></a>
<button>Save</button><input type="submit" value="Send">
<label for="name">Name</label><input id="name"><label>Email <input type="email"></label>
<textarea aria-label="Notes"></textarea></body></html>`

test('a page passing every static check scores 1 in each category', () => {
  const result = auditPreview(request(GOOD))
  assert(typeof result === 'object')
  assert.deepEqual(result.failures, [])
  assert.deepEqual(
    result.scores.map(({ id, score }) => [id, score]),
    [
      ['accessibility', 1],
      ['seo', 1],
      ['best-practices', 1],
    ],
  )
})

test('failing checks are reported with Lighthouse audit IDs and bounded examples', () => {
  const page = `<html><head><meta name="viewport" content="user-scalable=no">
<meta name="robots" content="noindex"><link rel="canonical" href="http://[bad">
<script>document.title = 'Never runs'</script></head><body>
<img src="/1.png"><img src="/2.png"><img src="/3.png"><img src="/4.png">
<a href="/x"></a><a href="javascript:void(0)">Run</a><a onclick="go()">Go</a>
<a href="/more">Click here</a><button></button><input id="lonely"><select></select>
</body></html>`
  const result = auditPreview(request(page, { status: 404, type: 'text/html' }))
  assert(typeof result === 'object')
  const failed = Object.fromEntries(result.failures.map((failure) => [failure.id, failure]))
  assert.deepEqual(Object.keys(failed).sort(), [
    'button-name',
    'canonical',
    'charset',
    'crawlable-anchors',
    'doctype',
    'document-title',
    'html-has-lang',
    'http-status-code',
    'image-alt',
    'is-crawlable',
    'label',
    'link-name',
    'link-text',
    'meta-description',
    'meta-viewport',
    'viewport',
  ])
  assert.equal(
    failed['image-alt'].description,
    '4 image(s) have no alt attribute: /1.png, /2.png, /3.png, and 1 more.',
  )
  assert.equal(failed['http-status-code'].description, 'The page returned HTTP 404.')
  assert.equal(failed['link-text'].description, '1 link(s) use generic text: "Click here".')
  assert.match(failed['crawlable-anchors'].description, /^2 link\(s\)/)
  assert.match(failed['label'].description, /^2 form field\(s\)/)
  // A script that would set the title never ran.
  assert.equal(failed['document-title'].title, 'Document has a <title> element')
  // html-lang-valid does not apply without a lang attribute, so it is neither passed nor failed.
  assert.equal(failed['html-lang-valid'], undefined)
  for (const { score } of result.scores) assert(score !== null && score < 0.5)
})

test('categories with nothing to check score null and headers count', () => {
  const minimal = '<!DOCTYPE html><html lang="xx-"><title>T</title><p>Text only</p>'
  const result = auditPreview(request(minimal, { robots: 'none', truncated: true }))
  assert(typeof result === 'object')
  const ids = result.failures.map((failure) => failure.id)
  assert(ids.includes('html-lang-valid'))
  assert(ids.includes('is-crawlable'))
  assert(!ids.includes('charset'), 'charset comes from the Content-Type header')
  assert.equal(ids.at(-1), 'osb-partial-source')
  // Accessibility: title passes, lang present but invalid. No images, links, buttons or fields.
  assert.equal(result.scores[0].score, 0.67)
  assert.equal(auditPreview(request('{}', { type: 'application/json' })), 'not_html')
  assert.equal(
    auditPreview({ ...request(''), body: { state: 'unavailable', reason: 'notCaptured' } }),
    'no_source',
  )
})
