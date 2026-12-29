import assert from 'node:assert/strict'
import test from 'node:test'
import { opener, osc52, webUrl } from './open-url.js'

test('only web links are opened, with the platform opener', () => {
  assert.equal(webUrl('https://osb.example/auth/device/ABCD'), 'https://osb.example/auth/device/ABCD')
  assert.equal(webUrl('file:///etc/passwd'), null)
  assert.equal(webUrl('javascript:alert(1)'), null)
  assert.equal(webUrl('not a url'), null)
  assert.deepEqual(opener('darwin'), ['open', []])
  assert.deepEqual(opener('linux'), ['xdg-open', []])
  assert.equal(opener('win32')[0], 'rundll32')
  assert.equal(osc52('hi'), '\x1b]52;c;aGk=\x07')
})
