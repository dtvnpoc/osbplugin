import type { DefaultTreeAdapterTypes } from 'parse5'

type Node = DefaultTreeAdapterTypes.Node
type Element = DefaultTreeAdapterTypes.Element

export type PreviewOption = { value: string; label: string; selected: boolean; disabled: boolean }
/**
 * A form control parsed from saved HTML. Its state lives only in the preview: it is edited by
 * fill, select, check and typed keys, and a form is never submitted.
 */
export type PreviewControl = {
  role: 'textbox' | 'checkbox' | 'radio' | 'combobox' | 'listbox' | 'button'
  label: string
  /** The input type, `textarea`, `select` or `button`. */
  type: string
  value: string
  checked: boolean
  options: PreviewOption[]
  disabled: boolean
  readOnly: boolean
  maxLength?: number
  /** Radios that share a name within one form uncheck each other. */
  group?: string
  /** The index of the control's form on the page, or -1 outside any form. */
  form: number
  /** How many of the page's links come before this control, for document order. */
  after: number
  /** The state the page loaded with, which a reset button restores. */
  initial: { value: string; checked: boolean; selected: boolean[] }
}
export type FieldChange =
  | { type: 'text'; value: string }
  | { type: 'type'; text: string }
  | { type: 'backspace' }
  | { type: 'select'; values: string[] }
  | { type: 'check'; checked: boolean }
  | { type: 'toggle' }
  | { type: 'step'; delta: 1 | -1 }
  /** A reset button: restores the initial state of every control in its form. */
  | { type: 'reset' }
export type FieldError = { code: 'operation_failed'; message: string }

export const MAX_CONTROLS = 32
const MAX_OPTIONS = 100
const MAX_VALUE = 10_000
const MAX_LABEL = 120
const TEXT_TYPES = new Set([
  'text',
  'email',
  'search',
  'tel',
  'url',
  'password',
  'number',
  'date',
  'time',
  'datetime-local',
  'month',
  'week',
])
const BUTTON_TYPES = new Set(['submit', 'button', 'reset', 'image'])
const SKIPPED = new Set([
  'head',
  'script',
  'style',
  'template',
  'iframe',
  'object',
  'svg',
  'math',
  'noscript',
])
// Text inside these is a control's value, not part of a label.
const NOT_LABEL_TEXT = new Set(['select', 'textarea', 'datalist', 'script', 'style'])

const isElement = (node: Node): node is Element => 'tagName' in node
const attr = (element: Element, name: string) =>
  element.attrs.find((item) => item.name === name)?.value
const has = (element: Element, name: string) => attr(element, name) !== undefined
const collapse = (text: string) => text.replace(/\s+/g, ' ').trim()

function textOf(element: Element | undefined, skip = NOT_LABEL_TEXT): string {
  if (!element) return ''
  const parts: string[] = []
  const stack: Node[] = [element]
  while (stack.length) {
    const node = stack.pop()!
    if ('value' in node && node.nodeName === '#text') parts.push(node.value)
    if (!isElement(node) || (node !== element && skip.has(node.tagName))) continue
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i])
  }
  return collapse(parts.join(' '))
}

/** The control a form element stands for, or undefined for anything else. */
function roleOf(element: Element): { role: PreviewControl['role']; type: string } | undefined {
  if (element.tagName === 'textarea') return { role: 'textbox', type: 'textarea' }
  if (element.tagName === 'select')
    return { role: has(element, 'multiple') ? 'listbox' : 'combobox', type: 'select' }
  if (element.tagName === 'button') {
    const type = (attr(element, 'type') ?? '').trim().toLowerCase()
    return { role: 'button', type: type === 'reset' || type === 'button' ? type : 'submit' }
  }
  if (element.tagName !== 'input') return
  const type = (attr(element, 'type') ?? 'text').trim().toLowerCase()
  if (type === 'checkbox' || type === 'radio') return { role: type, type }
  if (BUTTON_TYPES.has(type)) return { role: 'button', type }
  // Unknown types render as text fields. Hidden, file, range and color inputs are not listed.
  if (TEXT_TYPES.has(type) || !['hidden', 'file', 'range', 'color'].includes(type))
    return { role: 'textbox', type: TEXT_TYPES.has(type) ? type : 'text' }
}

function optionsOf(select: Element): PreviewOption[] {
  const options: PreviewOption[] = []
  const stack: { node: Node; disabled: boolean }[] = [{ node: select, disabled: false }]
  while (stack.length && options.length < MAX_OPTIONS) {
    const { node, disabled } = stack.pop()!
    if (!isElement(node)) continue
    if (node.tagName === 'option') {
      const text = textOf(node, new Set())
      options.push({
        value: (attr(node, 'value') ?? text).slice(0, 2048),
        label: (attr(node, 'label') ?? text).slice(0, MAX_LABEL),
        selected: has(node, 'selected'),
        disabled: disabled || has(node, 'disabled'),
      })
      continue
    }
    const inner = disabled || (node.tagName === 'optgroup' && has(node, 'disabled'))
    for (let i = node.childNodes.length - 1; i >= 0; i--)
      stack.push({ node: node.childNodes[i], disabled: inner })
  }
  return options
}

/**
 * The page's visible form controls in document order, with their initial state. `links` are the
 * link elements the page kept, so each control knows how many links precede it.
 */
export function collectControls(root: Node, links: Set<Node>): PreviewControl[] {
  // One pass in document order. Controls in hidden subtrees are left out, but links there still
  // count, because the preview keeps them.
  type Seen = { element: Element; after: number; hidden: boolean; form?: Element; label?: Element }
  const seen: Seen[] = []
  const stack: { node: Node; hidden: boolean; form?: Element; label?: Element }[] = [
    { node: root, hidden: false },
  ]
  let linksSeen = 0
  while (stack.length) {
    const { node, hidden: inHidden, form, label } = stack.pop()!
    if (!isElement(node)) {
      if ('childNodes' in node)
        for (let i = node.childNodes.length - 1; i >= 0; i--)
          stack.push({ node: node.childNodes[i], hidden: inHidden, form, label })
      continue
    }
    if (SKIPPED.has(node.tagName)) continue
    const hidden = inHidden || has(node, 'hidden') || attr(node, 'aria-hidden') === 'true'
    if (links.has(node)) linksSeen++
    seen.push({ element: node, after: linksSeen, hidden, form, label })
    const nextForm = node.tagName === 'form' ? node : form
    const nextLabel = node.tagName === 'label' ? node : label
    // A select's options and a textarea's text are its state, not more elements.
    if (node.tagName === 'select' || node.tagName === 'textarea') continue
    for (let i = node.childNodes.length - 1; i >= 0; i--)
      stack.push({ node: node.childNodes[i], hidden, form: nextForm, label: nextLabel })
  }
  const visible = seen.filter((item) => !item.hidden)
  const byID = new Map<string, Element>()
  const labelsFor = new Map<string, Element[]>()
  const forms: Element[] = []
  for (const { element } of seen) {
    const id = attr(element, 'id')
    if (id && !byID.has(id)) byID.set(id, element)
    const target = element.tagName === 'label' ? attr(element, 'for') : undefined
    if (target) labelsFor.set(target, [...(labelsFor.get(target) ?? []), element])
    if (element.tagName === 'form') forms.push(element)
  }

  const controls: PreviewControl[] = []
  for (const { element, after, form, label } of visible) {
    if (controls.length >= MAX_CONTROLS) break
    const kind = roleOf(element)
    if (!kind) continue
    const id = attr(element, 'id')
    const labelledBy = (attr(element, 'aria-labelledby') ?? '')
      .split(/\s+/)
      .map((ref) => textOf(byID.get(ref)))
      .filter(Boolean)
      .join(' ')
    const ownText =
      kind.role !== 'button'
        ? ''
        : element.tagName === 'button'
          ? textOf(element)
          : kind.type === 'image'
            ? (attr(element, 'alt') ?? '')
            : (attr(element, 'value') ??
              (kind.type === 'submit' ? 'Submit' : kind.type === 'reset' ? 'Reset' : ''))
    const name = collapse(
      labelledBy ||
        attr(element, 'aria-label') ||
        (kind.role === 'button' ? ownText : '') ||
        ((id &&
          labelsFor
            .get(id)
            ?.map((item) => textOf(item))
            .join(' ')) ??
          '') ||
        textOf(label) ||
        attr(element, 'placeholder') ||
        attr(element, 'title') ||
        attr(element, 'name') ||
        '',
    ).slice(0, MAX_LABEL)
    const max = Number.parseInt(attr(element, 'maxlength') ?? '', 10)
    const options = element.tagName === 'select' ? optionsOf(element) : []
    // As browsers do: in a single-choice dropdown the last selected option wins, or the first
    // enabled option is selected.
    if (kind.role === 'combobox') {
      const chosen = options.map((option) => option.selected).lastIndexOf(true)
      options.forEach((option, index) => (option.selected = index === chosen))
      if (chosen < 0 && !(Number(attr(element, 'size')) > 1)) {
        const first = options.find((option) => !option.disabled)
        if (first) first.selected = true
      }
    }
    const raw =
      element.tagName === 'textarea'
        ? element.childNodes.map((child) => ('value' in child ? child.value : '')).join('')
        : kind.role === 'textbox'
          ? (attr(element, 'value') ?? '').replace(/[\r\n]+/g, '')
          : (attr(element, 'value') ??
            (kind.role === 'checkbox' || kind.role === 'radio' ? 'on' : ''))
    const groupName = kind.role === 'radio' ? attr(element, 'name') : undefined
    const formIndex = form ? forms.indexOf(form) : -1
    const control: PreviewControl = {
      role: kind.role,
      label: name,
      type: kind.type,
      value: raw.slice(0, MAX_VALUE),
      checked: (kind.role === 'checkbox' || kind.role === 'radio') && has(element, 'checked'),
      options,
      disabled: has(element, 'disabled'),
      readOnly: kind.role === 'textbox' && has(element, 'readonly'),
      ...(Number.isInteger(max) && max >= 0 ? { maxLength: max } : {}),
      ...(groupName ? { group: `${formIndex}:${groupName}` } : {}),
      form: formIndex,
      after,
      initial: { value: '', checked: false, selected: [] },
    }
    // Only one radio in a group starts checked: the last one marked.
    if (control.checked && control.group)
      for (const other of controls) if (other.group === control.group) other.checked = false
    controls.push(control)
  }
  for (const control of controls) control.initial = saveState(control)
  return controls
}

const saveState = (control: PreviewControl) => ({
  value: control.value,
  checked: control.checked,
  selected: control.options.map((option) => option.selected),
})

/** A deep copy, so a page in history keeps its own state when another page is described. */
export const cloneControls = (controls: PreviewControl[]): PreviewControl[] =>
  controls.map((control) => ({
    ...control,
    options: control.options.map((option) => ({ ...option })),
    initial: { ...control.initial, selected: [...control.initial.selected] },
  }))

/** What a button does when clicked: only `submit` would send data, which a preview never does. */
export function buttonAction(control: PreviewControl) {
  if (control.role !== 'button' || control.form < 0) return 'none'
  if (control.type === 'reset') return 'reset'
  return control.type === 'submit' || control.type === 'image' ? 'submit' : 'none'
}

const clip = (value: string, max = MAX_VALUE) => Array.from(value).slice(0, max).join('')

/**
 * Applies a change to one control the way a browser would, without running script or
 * submitting a form. Returns why the change is impossible, or undefined once it is applied.
 */
export function applyChange(
  controls: PreviewControl[],
  index: number,
  change: FieldChange,
): FieldError | undefined {
  const control = controls[index]
  const failed = (message: string): FieldError => ({ code: 'operation_failed', message })
  if (!control) return failed('This ref names no form control.')
  if (control.disabled) return failed('This control is disabled.')
  if (change.type === 'reset') {
    if (buttonAction(control) !== 'reset') return failed('Only a reset button resets a form.')
    for (const other of controls)
      if (other.form === control.form) {
        other.value = other.initial.value
        other.checked = other.initial.checked
        other.options.forEach((option, i) => (option.selected = other.initial.selected[i]))
      }
    return
  }
  const textual = change.type === 'text' || change.type === 'type' || change.type === 'backspace'
  if (textual && control.role !== 'textbox')
    return failed(
      'Only text fields take text. Use select for dropdowns and check for checkboxes and radio buttons.',
    )
  const limit = Math.min(control.maxLength ?? MAX_VALUE, MAX_VALUE)
  const multiline = control.type === 'textarea'
  if (change.type === 'text') {
    if (control.readOnly) return failed('This field is read-only.')
    const value = multiline ? change.value : change.value.replace(/[\r\n]+/g, '')
    if (control.type === 'number' && value.trim() && !Number.isFinite(Number(value)))
      return failed('This number field only accepts a number.')
    control.value = clip(value, limit)
    return
  }
  if (change.type === 'type') {
    // A browser ignores keys typed into a read-only or full field, and non-numeric ones in a
    // number field.
    if (control.readOnly) return
    if (control.type === 'number' && !/^[\d.eE+-]$/.test(change.text)) return
    if (change.text === '\n' && !multiline) return
    control.value = clip(control.value + change.text, limit)
    return
  }
  if (change.type === 'backspace') {
    if (!control.readOnly) control.value = Array.from(control.value).slice(0, -1).join('')
    return
  }
  if (change.type === 'select' || change.type === 'step') {
    if (control.role !== 'combobox' && control.role !== 'listbox')
      return failed(
        'Only dropdowns take select. Use fill for text fields and check for checkboxes.',
      )
    if (change.type === 'step') {
      if (control.role !== 'combobox') return
      const current = control.options.findIndex((option) => option.selected)
      for (
        let next = current + change.delta;
        next >= 0 && next < control.options.length;
        next += change.delta
      )
        if (!control.options[next].disabled) {
          control.options.forEach((option, i) => (option.selected = i === next))
          return
        }
      return
    }
    if (control.role === 'combobox' && change.values.length !== 1)
      return failed('This dropdown takes one value. Pass a single option value.')
    const chosen = new Set<PreviewOption>()
    for (const value of change.values) {
      const option =
        control.options.find((item) => item.value === value) ??
        control.options.find((item) => item.label === value)
      if (!option)
        return failed(
          `No option has the value ${JSON.stringify(value.slice(0, 200))}. Take an interactive snapshot for the option values.`,
        )
      if (option.disabled)
        return failed(`The option ${JSON.stringify(value.slice(0, 200))} is disabled.`)
      chosen.add(option)
    }
    for (const option of control.options) option.selected = chosen.has(option)
    return
  }
  if (control.role !== 'checkbox' && control.role !== 'radio')
    return failed('Only checkboxes and radio buttons can be checked.')
  const checked =
    change.type === 'toggle' ? control.role === 'radio' || !control.checked : change.checked
  if (control.role === 'radio' && !checked) {
    if (control.checked)
      return failed('A radio button cannot be unchecked. Check another option in its group.')
    return
  }
  if (control.role === 'radio' && control.group)
    for (const other of controls) if (other.group === control.group) other.checked = false
  control.checked = checked
}

const quoted = (text: string) => JSON.stringify(text.replace(/\s+/g, ' '))

/** How a control reads in an interactive snapshot: one line, plus one per dropdown option. */
export function controlLines(control: PreviewControl, ref: string, focused: boolean) {
  const flags = [
    control.checked && 'checked',
    control.disabled && 'disabled',
    control.readOnly && 'readonly',
    focused && 'focused',
  ]
    .filter(Boolean)
    .map((flag) => ` [${flag}]`)
    .join('')
  const action = buttonAction(control)
  const head = `- ${control.role} ${quoted(control.label)} [ref=${ref}]${flags}${action === 'submit' ? ' (submits form)' : action === 'reset' ? ' (resets form)' : ''}`
  if (control.role === 'textbox')
    return [
      control.type === 'password'
        ? `${head}: ${control.value ? `(${Array.from(control.value).length} hidden characters)` : '""'}`
        : `${head}: ${JSON.stringify(control.value)}`,
    ]
  if (control.role !== 'combobox' && control.role !== 'listbox') return [head]
  const selected = control.options.find((option) => option.selected)
  return [
    control.role === 'combobox' ? `${head}: ${quoted(selected?.label ?? '')}` : head,
    ...control.options.map(
      (option) =>
        `  - option ${quoted(option.label)}${option.selected ? ' [selected]' : ''}${option.disabled ? ' [disabled]' : ''} (value=${JSON.stringify(option.value)})`,
    ),
  ]
}

/** A short state for the chat panel: never a password, at most 200 characters. */
export function controlState(control: PreviewControl) {
  if (control.role === 'textbox')
    return control.type === 'password'
      ? '•'.repeat(Math.min(Array.from(control.value).length, 12))
      : clip(control.value, 200)
  if (control.role === 'combobox' || control.role === 'listbox')
    return clip(
      control.options
        .filter((option) => option.selected)
        .map((option) => option.label)
        .join(', '),
      200,
    )
  return ''
}
