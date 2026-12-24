import assert from 'node:assert/strict'
import { test } from 'node:test'
import { browserTabs, describePreview } from './browser-tabs.js'

const url = new URL('http://127.0.0.1:3000/form')
const page = (html: string) => describePreview(url, 200, 'text/html', html)

const FORM = `<title>Sign up</title><a href="/home">Home</a>
<form action="/submit" method="post">
  <label for="name">Full name</label><input id="name" name="name" value="Ada">
  <label>Password <input type="password" name="pw" value="hunter2"></label>
  <input type="email" placeholder="Email address" maxlength="10">
  <textarea aria-label="Bio">Line one</textarea>
  <select name="plan" aria-label="Plan"><option value="free">Free</option>
    <option value="pro" selected>Pro</option><option value="max" disabled>Max</option></select>
  <select multiple aria-label="Tags"><option value="a">Alpha</option><option value="b">Beta</option></select>
  <label><input type="checkbox" name="terms"> Accept terms</label>
  <label><input type="radio" name="size" value="s" checked> Small</label>
  <label><input type="radio" name="size" value="l"> Large</label>
  <input type="hidden" name="csrf" value="SECRET_TOKEN">
  <input type="text" aria-label="Locked" disabled>
  <input aria-label="Fixed" value="keep" readonly>
  <div hidden><input aria-label="Invisible"></div>
  <button type="reset">Clear</button><button>Create account</button>
</form>
<a href="/help">Help</a><button type="button">Menu</button>`

test('interactive snapshots list form controls in document order with their state', () => {
  const tabs = browserTabs()
  const id = tabs.open(page(FORM))
  const content = tabs.controls(id, 8192, Infinity)!.content
  assert.equal(
    content,
    [
      '- link "Home" [ref=e1] (http://127.0.0.1:3000/home)',
      '- textbox "Full name" [ref=e2]: "Ada"',
      '- textbox "Password" [ref=e3]: (7 hidden characters)',
      '- textbox "Email address" [ref=e4]: ""',
      '- textbox "Bio" [ref=e5]: "Line one"',
      '- combobox "Plan" [ref=e6]: "Pro"',
      '  - option "Free" (value="free")',
      '  - option "Pro" [selected] (value="pro")',
      '  - option "Max" [disabled] (value="max")',
      '- listbox "Tags" [ref=e7]',
      '  - option "Alpha" (value="a")',
      '  - option "Beta" (value="b")',
      '- checkbox "Accept terms" [ref=e8]',
      '- radio "Small" [ref=e9] [checked]',
      '- radio "Large" [ref=e10]',
      '- textbox "Locked" [ref=e11] [disabled]: ""',
      '- textbox "Fixed" [ref=e12] [readonly]: "keep"',
      '- button "Clear" [ref=e13] (resets form)',
      '- button "Create account" [ref=e14] (submits form)',
      '- link "Help" [ref=e15] (http://127.0.0.1:3000/help)',
      '- button "Menu" [ref=e16]',
    ].join('\n'),
  )
  // Hidden inputs, hidden subtrees and the password value never appear.
  assert.doesNotMatch(content, /SECRET_TOKEN|csrf|Invisible|hunter2/)
  // A find with interactive matches control labels too.
  assert.equal(
    tabs.controls(id, 8192, Infinity, 'terms')!.content,
    '- checkbox "Accept terms" [ref=e8]',
  )
  const frame = tabs.frame().page!
  assert.equal(frame.controls?.length, 14)
  assert.deepEqual(frame.controls?.[1], {
    role: 'textbox',
    label: 'Password',
    state: '•••••••',
    checked: false,
    disabled: false,
  })
})

test('form edits follow browser rules, apply all or nothing and never touch the source', () => {
  const tabs = browserTabs()
  const id = tabs.open(page(FORM))
  const ref = (name: string) => {
    const target = tabs.target(id, name)
    assert(target && typeof target === 'object' && target.kind === 'control')
    return target.index
  }
  const edit = (name: string, change: Parameters<typeof tabs.edit>[1][number]['change']) =>
    tabs.edit(id, [{ index: ref(name), change }])
  assert.equal(edit('e2', { type: 'text', value: 'Grace\nHopper' }), null)
  assert.equal(edit('e4', { type: 'text', value: 'someone@example.com' }), null)
  assert.equal(edit('e5', { type: 'text', value: 'Two\nlines' }), null)
  assert.equal(edit('e6', { type: 'select', values: ['free'] }), null)
  assert.equal(edit('e7', { type: 'select', values: ['a', 'Beta'] }), null)
  assert.equal(edit('e8', { type: 'check', checked: true }), null)
  assert.equal(edit('e10', { type: 'check', checked: true }), null)
  const content = tabs.controls(id, 8192, Infinity)!.content
  assert.match(content, /textbox "Full name" \[ref=e2\]: "GraceHopper"/)
  assert.match(content, /textbox "Email address" \[ref=e4\]: "someone@ex"/, 'maxlength 10')
  assert.match(content, /textbox "Bio" \[ref=e5\]: "Two\\nlines"/)
  assert.match(content, /combobox "Plan" \[ref=e6\]: "Free"/)
  assert.match(content, /option "Alpha" \[selected\][\s\S]*option "Beta" \[selected\]/)
  assert.match(content, /checkbox "Accept terms" \[ref=e8\] \[checked\]/)
  assert.match(content, /radio "Small" \[ref=e9\]\n/)
  assert.match(content, /radio "Large" \[ref=e10\] \[checked\]/)

  const refused: [string, Parameters<typeof edit>[1], RegExp][] = [
    ['e11', { type: 'text', value: 'x' }, /disabled/],
    ['e12', { type: 'text', value: 'x' }, /read-only/],
    ['e8', { type: 'text', value: 'x' }, /Only text fields/],
    ['e2', { type: 'select', values: ['x'] }, /Only dropdowns/],
    ['e6', { type: 'select', values: ['max'] }, /disabled/],
    ['e6', { type: 'select', values: ['nope'] }, /No option has the value "nope"/],
    ['e6', { type: 'select', values: ['free', 'pro'] }, /takes one value/],
    ['e2', { type: 'check', checked: true }, /Only checkboxes/],
    ['e10', { type: 'check', checked: false }, /cannot be unchecked/],
  ]
  for (const [name, change, message] of refused) {
    const error = edit(name, change)
    assert(error, name)
    assert.equal(error.code, 'operation_failed')
    assert.match(error.message, message)
  }
  // All or nothing: the failing second edit leaves the first unapplied.
  const before = tabs.controls(id, 8192, Infinity)!.content
  const error = tabs.edit(id, [
    { index: ref('e2'), change: { type: 'text', value: 'Changed' } },
    { index: ref('e11'), change: { type: 'text', value: 'x' } },
  ])
  assert.equal(error?.at, 1)
  assert.equal(tabs.controls(id, 8192, Infinity)!.content, before)

  // Typing respects read-only, maxlength and number fields, and reset restores the form.
  assert.equal(edit('e12', { type: 'type', text: 'z' }), null)
  assert.match(
    tabs.controls(id, 8192, Infinity)!.content,
    /"Fixed" \[ref=e12\] \[readonly\]: "keep"/,
  )
  assert.equal(edit('e13', { type: 'reset' }), null)
  const reset = tabs.controls(id, 8192, Infinity)!.content
  assert.match(reset, /"Full name" \[ref=e2\]: "Ada"/)
  assert.match(reset, /combobox "Plan" \[ref=e6\]: "Pro"/)
  assert.match(reset, /radio "Small" \[ref=e9\] \[checked\]/)
  assert.match(reset, /checkbox "Accept terms" \[ref=e8\]\n/)
  // The saved text never includes form values.
  assert.doesNotMatch(tabs.snapshot(id, 8192, Infinity)!.content, /Ada|Grace/)
})

test('form state belongs to its history page and resets with a new document', () => {
  const tabs = browserTabs()
  const id = tabs.open(page('<input aria-label="Query">'))
  assert.equal(tabs.edit(id, [{ index: 0, change: { type: 'text', value: 'kept' } }]), null)
  tabs.navigate(id, page('<input aria-label="Other">'))
  assert.equal(tabs.controls(id, 8192, Infinity)!.content, '- textbox "Other" [ref=e2]: ""')
  tabs.travel(id, 'back')
  // Going back restores the page as the agent left it, like a browser's form restoration.
  assert.equal(tabs.controls(id, 8192, Infinity)!.content, '- textbox "Query" [ref=e3]: "kept"')
  assert.equal(tabs.target(id, 'e1'), 'stale')
  // Tab focus skips disabled controls.
  const mixed = tabs.open(
    page('<a href="/a">A</a><input aria-label="Off" disabled><input aria-label="On">'),
  )
  // Each tab numbers its own refs: A is e1, Off is e2, On is e3.
  assert.equal(tabs.moveFocus(mixed, 1), 'e1')
  assert.equal(tabs.moveFocus(mixed, 1), 'e3')
  assert.equal(tabs.frame().page?.focusedControl, 1)
  assert.equal(tabs.frame().page?.focusedLink, -1)
})
