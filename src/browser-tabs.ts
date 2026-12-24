import { randomUUID } from 'node:crypto'
import { parse, type DefaultTreeAdapterTypes } from 'parse5'
import {
  applyChange,
  cloneControls,
  collectControls,
  controlLines,
  controlState,
  type FieldChange,
  type PreviewControl,
} from './browser-form.js'

export type PreviewHeader = { name: string; value: string }
/** The one HTTP request that produced a saved preview, kept with that page. */
export type PreviewRequest = {
  id: string
  url: string
  method: 'GET'
  resourceType: 'document'
  timestampMs: number
  statusCode: number
  durationMs: number
  requestHeaders: PreviewHeader[]
  responseHeaders: PreviewHeader[]
  headersTruncated: boolean
  /** Response text as received (up to the preview limit), or why it was not kept. */
  body:
    | { state: 'text'; text: string; truncated: boolean }
    | { state: 'empty' }
    | { state: 'unavailable'; reason: 'binary' | 'notCaptured' }
}

export type PreviewFile = {
  /** Workspace-relative path with forward slashes. */
  path: string
  /** The folder whose files the page's links may open: the folder of the file OpenCode showed. */
  scope: string
  /** Whether OpenCode authorized this file itself, rather than the page reaching it by a link. */
  authorized: boolean
  /** The file's text as read, up to the preview limit. */
  source: string
  truncated: boolean
}

export type PreviewPage = {
  url: string
  status: number
  text: string
  truncated: boolean
  title: string
  links: { url: string; label: string }[]
  /** Visible form controls with their current state. They never submit and run no script. */
  controls?: PreviewControl[]
  request?: PreviewRequest
  /**
   * A workspace file shown by path instead of fetched: its workspace-relative path, the folder
   * its links may reach, and the source text the preview read.
   */
  file?: PreviewFile
  /** Vertical scroll in CSS pixels, kept with the page so back/forward restore it. */
  scrollY?: number
}

// Scroll positions use an estimated layout: wrapped 80-column lines, 16 CSS pixels each.
const LINE_PX = 16
const COLUMNS = 80
function scrollHeight(page: PreviewPage) {
  const lines = page.text
    .split('\n')
    .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / COLUMNS)), 0)
  return (lines + page.links.length + (page.controls?.length ?? 0)) * LINE_PX
}

const MAX_HISTORY_PAGES = 9 // Current preview plus up to eight other completed pages.
export const MAX_PREVIEW_TEXT = 8_192
export const PREVIEW_TRUNCATION_NOTICE = '\n[Preview truncated]'

type Link = PreviewPage['links'][number]
/** What an element ref names: a link, or a form control by its index in `page.controls`. */
export type RefTarget = { kind: 'link'; link: Link } | { kind: 'control'; index: number }
type Tab = {
  id: string
  pages: PreviewPage[]
  index: number
  generation: number
  /**
   * Element refs for the current document's links and form controls, in document order.
   * Every document change issues new ones.
   */
  refs: Map<string, RefTarget>
  lastRef: number
  /** The ref of the element with keyboard focus in the current document, if any. */
  focusedRef?: string
}
const currentPage = (tab: Tab) => tab.pages[tab.index]
/** Links and controls in document order. */
function elements(page: PreviewPage): RefTarget[] {
  const items: RefTarget[] = []
  const controls = page.controls ?? []
  let next = 0
  // Each control follows the `after` links that precede it in the document.
  for (let link = 0; link <= page.links.length; link++) {
    while (next < controls.length && controls[next].after <= link)
      items.push({ kind: 'control', index: next++ })
    if (link < page.links.length) items.push({ kind: 'link', link: page.links[link] })
  }
  return items
}
function issueRefs(tab: Tab) {
  tab.refs = new Map(elements(currentPage(tab)).map((item) => [`e${++tab.lastRef}`, item]))
  tab.focusedRef = undefined
}
const quoted = (text: string) => JSON.stringify(text.replace(/\s+/g, ' '))
const focusable = (page: PreviewPage, item: RefTarget) =>
  item.kind === 'link' || !page.controls![item.index].disabled

export function clipPreviewText(text: string, limit: number) {
  if (text.length <= limit) return text
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

function findMatches(text: string, query: string) {
  if (!query.trim()) return ''
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text.match(new RegExp(literal, 'giu'))?.join('\n') ?? ''
}

export function browserTabs() {
  const tabs = new Map<string, Tab>()
  let focusedTabID: string | null = null
  /** Resolves a ref in the tab's current document: `stale` if issued earlier, else `unknown`. */
  function resolve(tab: Tab, ref: string): RefTarget | 'stale' | 'unknown' {
    const name = ref.replace(/^@/, '')
    const issued = /^e[1-9]\d*$/.test(name) ? Number(name.slice(1)) : 0
    return tab.refs.get(name) ?? (issued && issued <= tab.lastRef ? 'stale' : 'unknown')
  }
  return {
    full: () => tabs.size >= 6,
    has: (id: string) => tabs.has(id),
    open(page: PreviewPage, { focus = true } = {}) {
      const id = `tab_${randomUUID()}`
      const tab: Tab = { id, pages: [page], index: 0, generation: 0, refs: new Map(), lastRef: 0 }
      issueRefs(tab)
      tabs.set(id, tab)
      if (focus) focusedTabID = id
      return id
    },
    /**
     * The current document's links and form controls as refs, one per line (dropdowns add a
     * line per option), within the same limits as snapshots.
     */
    controls(id: string, maxChars: number, maxLines: number, query?: string) {
      const tab = tabs.get(id)
      if (!tab) return
      const wanted = query?.trim().toLowerCase()
      if (wanted === '') return { content: '', truncated: false }
      const page = currentPage(tab)
      const text = Array.from(tab.refs)
        .flatMap(([ref, item]) => {
          const focused = ref === tab.focusedRef
          if (item.kind === 'link') {
            if (wanted && !item.link.label.toLowerCase().includes(wanted)) return []
            return [
              `- link ${quoted(item.link.label)} [ref=${ref}]${focused ? ' [focused]' : ''} (${item.link.url})`,
            ]
          }
          const control = page.controls![item.index]
          if (wanted && !control.label.toLowerCase().includes(wanted)) return []
          return controlLines(control, ref, focused)
        })
        .join('\n')
      const content = clipPreviewText(text.split('\n').slice(0, maxLines).join('\n'), maxChars)
      return { content, truncated: content.length < text.length }
    },
    /**
     * The link a ref names in the current document. `stale` means the ref came from an
     * earlier document of this tab; `unknown` means this tab never issued it, and `control`
     * that it names a form control.
     */
    link(id: string, ref: string): Link | 'stale' | 'unknown' | 'control' | undefined {
      const tab = tabs.get(id)
      if (!tab) return
      const target = resolve(tab, ref)
      return typeof target === 'string' ? target : target.kind === 'link' ? target.link : 'control'
    },
    /** What a ref names in the tab's current document. */
    target(id: string, ref: string) {
      const tab = tabs.get(id)
      if (tab) return resolve(tab, ref)
    },
    /** A copy of a form control's current state. */
    control(id: string, index: number) {
      const tab = tabs.get(id)
      const control = tab && currentPage(tab).controls?.[index]
      return control && cloneControls([control])[0]
    },
    /**
     * Applies form edits in order, all or none. Undefined when the tab is gone, null once every
     * edit applied, or the first failure and its position.
     */
    edit(id: string, edits: { index: number; change: FieldChange }[]) {
      const tab = tabs.get(id)
      if (!tab) return
      const page = currentPage(tab)
      const draft = cloneControls(page.controls ?? [])
      for (const [at, { index, change }] of edits.entries()) {
        const error = applyChange(draft, index, change)
        if (error) return { ...error, at }
      }
      if (page.controls) page.controls = draft
      return null
    },
    /** Focuses a ref's element, as clicking a control does. */
    focusRef(id: string, ref: string) {
      const tab = tabs.get(id)
      if (tab && tab.refs.has(ref.replace(/^@/, ''))) tab.focusedRef = ref.replace(/^@/, '')
    },
    /**
     * Moves keyboard focus through links and enabled controls like Tab (1) or Shift+Tab (-1);
     * null leaves the page's elements.
     */
    moveFocus(id: string, step: 1 | -1) {
      const tab = tabs.get(id)
      if (!tab) return
      const page = currentPage(tab)
      const refs = [...tab.refs].filter(([, item]) => focusable(page, item)).map(([ref]) => ref)
      const at = tab.focusedRef === undefined ? -1 : refs.indexOf(tab.focusedRef)
      const next = at < 0 ? (step === 1 ? 0 : refs.length - 1) : at + step
      tab.focusedRef = refs[next]
      return tab.focusedRef ?? null
    },
    /** The focused element and its ref, or null when nothing has focus. */
    focused(id: string) {
      const tab = tabs.get(id)
      if (!tab) return
      const target = tab.focusedRef && tab.refs.get(tab.focusedRef)
      return target ? { ref: tab.focusedRef!, target } : null
    },

    url(id: string) {
      const tab = tabs.get(id)
      if (tab) return currentPage(tab).url
    },
    /** The request that loaded the tab's current document. Earlier pages keep their own. */
    request(id: string) {
      const tab = tabs.get(id)
      if (tab) return currentPage(tab).request
    },
    /** The workspace file the tab's current document shows, if it came from one. */
    file(id: string) {
      const tab = tabs.get(id)
      if (tab) return currentPage(tab).file
    },
    /** The tab whose current document has this address. */
    showing(url: string) {
      for (const tab of tabs.values()) if (currentPage(tab).url === url) return tab.id
    },
    snapshot(id: string, maxChars: number, maxLines: number, query?: string) {
      const tab = tabs.get(id)
      if (!tab) return
      const page = currentPage(tab)
      const text = query === undefined ? page.text : findMatches(page.text, query)
      const content = clipPreviewText(text.split('\n').slice(0, maxLines).join('\n'), maxChars)
      return { content, truncated: page.truncated || content.length < text.length }
    },
    navigate(id: string, page: PreviewPage, { focus = true, replace = false } = {}) {
      const tab = tabs.get(id)
      if (!tab) return
      if (replace) tab.pages[tab.index] = page
      else {
        tab.pages.splice(tab.index + 1, tab.pages.length, page)
        if (tab.pages.length > MAX_HISTORY_PAGES) tab.pages.shift()
        tab.index = tab.pages.length - 1
      }
      tab.generation++
      issueRefs(tab)
      if (focus) focusedTabID = id
    },
    travel(id: string, direction: 'back' | 'forward') {
      const tab = tabs.get(id)
      if (!tab) return false
      const next = tab.index + (direction === 'back' ? -1 : 1)
      if (next < 0 || next >= tab.pages.length) return false
      tab.index = next
      tab.generation++
      issueRefs(tab)
      return true
    },
    /** Scrolls the current page, clamped to its estimated height. Returns the new position. */
    scroll(id: string, deltaY: number) {
      const tab = tabs.get(id)
      if (!tab) return
      const page = currentPage(tab)
      page.scrollY = Math.min(Math.max(0, (page.scrollY ?? 0) + deltaY), scrollHeight(page))
      return page.scrollY
    },
    select(id: string) {
      focusedTabID = id
    },
    close(id: string) {
      tabs.delete(id)
      if (focusedTabID === id) focusedTabID = [...tabs.keys()].at(-1) ?? null
    },
    inventory() {
      return {
        focusedTabID,
        tabs: Array.from(tabs.values(), (tab) => ({
          id: tab.id,
          url: currentPage(tab).url,
          title: currentPage(tab).title,
          generation: tab.generation,
          loading: false,
          canGoBack: tab.index > 0,
          canGoForward: tab.index < tab.pages.length - 1,
        })),
      }
    },
    frame() {
      const focused = focusedTabID ? tabs.get(focusedTabID) : undefined
      const page = focused && currentPage(focused)
      const target = focused?.focusedRef ? focused.refs.get(focused.focusedRef) : undefined
      const display = page && {
        url: page.url,
        status: page.status,
        title: page.title,
        links: page.links,
        text: page.text + (page.truncated ? PREVIEW_TRUNCATION_NOTICE : ''),
        // The chat shows the same fraction of the page, whatever its own layout.
        scroll: { y: page.scrollY ?? 0, max: scrollHeight(page) },
        // Which link has keyboard focus, as an index into `links`.
        focusedLink: target?.kind === 'link' ? page.links.indexOf(target.link) : -1,
        // Form controls as the agent left them. A password shows only as dots.
        ...(page.controls && {
          controls: page.controls.map((control) => ({
            role: control.role,
            label: control.label,
            state: controlState(control),
            checked: control.checked,
            disabled: control.disabled,
          })),
          focusedControl: target?.kind === 'control' ? target.index : -1,
        }),
      }
      return {
        type: 'tabs',
        focusedTabID,
        tabs: Array.from(tabs.values(), (tab) => ({
          id: tab.id,
          url: currentPage(tab).url,
          title: currentPage(tab).title,
        })),
        ...(display ? { page: display } : {}),
      }
    },
  }
}

const ignored = new Set([
  'head',
  'script',
  'style',
  'template',
  'iframe',
  'form',
  'object',
  'svg',
  'math',
  'noscript',
])

/** A link a fetched page may follow: same origin, no credentials. Opaque origins never match. */
function sameOrigin(page: URL) {
  return (target: URL) =>
    page.origin !== 'null' &&
    target.origin === page.origin &&
    !target.username &&
    !target.password &&
    target.href.length <= 2048
      ? target.href
      : undefined
}

/**
 * Pure parsing: never executes a document or loads its subresources. `follow` decides which
 * links the page keeps and the address each one opens.
 */
export function describePreview(
  url: URL,
  status: number,
  mime: string,
  source: string,
  truncated = false,
  follow: (target: URL) => string | undefined = sameOrigin(url),
): PreviewPage {
  const textSource = clipPreviewText(source, MAX_PREVIEW_TEXT)
  const page: PreviewPage = {
    url: url.href,
    status,
    title: url.host + url.pathname,
    text: textSource,
    truncated: truncated || textSource.length < source.length,
    links: [],
  }
  if (mime !== 'text/html') return page
  type Node = DefaultTreeAdapterTypes.Node
  const tree = parse(textSource)
  const text: string[] = []
  const linkNodes = new Set<Node>()
  // Iterative traversal also bounds call stack for heavily nested documents.
  const stack: { node: Node; anchor?: { url: string; label: string } }[] = [{ node: tree }]
  while (stack.length) {
    const { node, anchor } = stack.pop()!
    if ('value' in node && node.nodeName === '#text') {
      text.push(node.value)
      if (anchor && anchor.label.length < 120) anchor.label += node.value.slice(0, 120)
    }
    let link = anchor
    if ('tagName' in node) {
      if (node.tagName === 'title' && 'childNodes' in node) {
        const title = node.childNodes
          .map((child) => ('value' in child ? child.value : ''))
          .join('')
          .trim()
        if (title) page.title = title.slice(0, 120)
        continue
      }
      if (ignored.has(node.tagName) && node.tagName !== 'head') continue
      if (
        node.tagName === 'a' &&
        node.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
        page.links.length < 8
      ) {
        const href = node.attrs.find((attr) => attr.name === 'href')?.value
        try {
          if (!href || href.startsWith('#')) continue
          // Deliberately ignore document <base>; constrain links to this page's origin.
          const target = new URL(href, url)
          target.hash = ''
          const address = follow(target)
          if (address) {
            link = { url: address, label: '' }
            page.links.push(link)
            linkNodes.add(node)
          }
        } catch {
          /* not a valid link */
        }
      }
    }
    if ('childNodes' in node)
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        stack.push({ node: node.childNodes[i], anchor: link })
      }
  }
  const body = text.join(' ').replace(/\s+/g, ' ').trim()
  page.text = clipPreviewText(body, MAX_PREVIEW_TEXT)
  page.truncated ||= page.text.length < body.length
  page.title = page.title.slice(0, 120)
  const controls = collectControls(tree, linkNodes)
  if (controls.length) page.controls = controls
  for (const link of page.links)
    link.label =
      link.label.trim().replace(/\s+/g, ' ').slice(0, 120) ||
      new URL(link.url).pathname.slice(0, 120)
  return page
}
