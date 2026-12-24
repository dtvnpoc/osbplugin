import { parse, type DefaultTreeAdapterTypes } from 'parse5'
import type { PreviewRequest } from './browser-tabs.js'

/** What an audit reads: the document's address, status, headers and saved source. */
export type AuditSource = Pick<PreviewRequest, 'url' | 'statusCode' | 'responseHeaders' | 'body'>

type Node = DefaultTreeAdapterTypes.Node
type Element = DefaultTreeAdapterTypes.Element
type Category = 'accessibility' | 'seo' | 'best-practices'
type Audit = {
  id: string
  title: string
  categories: Category[]
  /** null when the page has nothing the audit applies to; it then does not count. */
  passed: boolean | null
  detail: string
}

const CATEGORIES: { id: Category; title: string }[] = [
  { id: 'accessibility', title: 'Accessibility (static HTML checks)' },
  { id: 'seo', title: 'SEO (static HTML checks)' },
  { id: 'best-practices', title: 'Best Practices (static HTML checks)' },
]
// Lighthouse's list of link texts that do not describe their destination.
const GENERIC_LINK_TEXT = new Set([
  'click here',
  'click this',
  'go',
  'here',
  'information',
  'learn more',
  'more',
  'more info',
  'more information',
  'right here',
  'read more',
  'see more',
  'start',
  'this',
  'link',
])
const UNLABELED_INPUTS = new Set(['hidden', 'submit', 'reset', 'button', 'image'])
const MAX_EXAMPLES = 3

const isElement = (node: Node): node is Element => 'tagName' in node
const attr = (element: Element, name: string) =>
  element.attrs.find((item) => item.name === name)?.value

/** Visible text of an element, counting image alt text as a link or button name. */
function textOf(element: Element | undefined): string {
  if (!element) return ''
  const parts: string[] = []
  const stack: Node[] = [element]
  while (stack.length) {
    const node = stack.pop()!
    if ('value' in node && node.nodeName === '#text') parts.push(node.value)
    if (!isElement(node)) continue
    if (node !== element && (node.tagName === 'script' || node.tagName === 'style')) continue
    if (node.tagName === 'img') parts.push(attr(node, 'alt') ?? '')
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i])
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function hasName(element: Element, byID: Map<string, Element>) {
  const labelledBy = (attr(element, 'aria-labelledby') ?? '')
    .split(/\s+/)
    .some((id) => id && textOf(byID.get(id)))
  return (
    !!textOf(element) ||
    !!attr(element, 'aria-label')?.trim() ||
    !!attr(element, 'title')?.trim() ||
    labelledBy
  )
}

function examples(elements: Element[], describe: (element: Element) => string) {
  const shown = elements.slice(0, MAX_EXAMPLES).map(describe).join(', ')
  return elements.length > MAX_EXAMPLES
    ? `${shown}, and ${elements.length - MAX_EXAMPLES} more`
    : shown
}
const tag = (element: Element) => {
  const id = attr(element, 'id')
  const href = attr(element, 'href')
  return `<${element.tagName}${id ? ` id="${id}"` : ''}${href ? ` href="${href.slice(0, 80)}"` : ''}>`
}

function audits(request: AuditSource, source: string): Audit[] {
  const document = parse(source)
  const elements: Element[] = []
  const stack: Node[] = [document]
  // Iterative traversal bounds the call stack for deeply nested pages.
  while (stack.length) {
    const node = stack.pop()!
    if (isElement(node)) elements.push(node)
    if ('childNodes' in node)
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i])
  }
  const byTag = (name: string) => elements.filter((element) => element.tagName === name)
  const byID = new Map(
    elements.flatMap((element) => {
      const id = attr(element, 'id')
      return id ? [[id, element] as const] : []
    }),
  )
  const meta = (name: string) =>
    byTag('meta').find((element) => attr(element, 'name')?.toLowerCase() === name)
  const header = (name: string) =>
    request.responseHeaders.find((item) => item.name.toLowerCase() === name)?.value ?? ''
  const audit = (
    id: string,
    title: string,
    categories: Category[],
    failing: Element[] | boolean,
    applicable: boolean,
    detail: (failing: Element[]) => string,
  ): Audit => {
    const list = Array.isArray(failing) ? failing : []
    const passed = !applicable ? null : Array.isArray(failing) ? !failing.length : !failing
    return { id, title, categories, passed, detail: passed === false ? detail(list) : '' }
  }

  const html = byTag('html')[0]
  const lang = (html && attr(html, 'lang')?.trim()) ?? ''
  const anchors = byTag('a')
  const links = anchors.filter((element) => attr(element, 'href') !== undefined)
  const images = byTag('img').filter(
    (element) =>
      !['presentation', 'none'].includes(attr(element, 'role') ?? '') &&
      attr(element, 'aria-hidden') !== 'true',
  )
  const buttons = elements.filter(
    (element) =>
      element.tagName === 'button' ||
      (element.tagName === 'input' &&
        ['button', 'submit', 'reset'].includes((attr(element, 'type') ?? '').toLowerCase())),
  )
  const fields = elements.filter(
    (element) =>
      element.tagName === 'select' ||
      element.tagName === 'textarea' ||
      (element.tagName === 'input' &&
        !UNLABELED_INPUTS.has((attr(element, 'type') ?? 'text').toLowerCase())),
  )
  const labelFor = new Set(
    byTag('label').flatMap((element) => {
      const target = attr(element, 'for')
      return target ? [target] : []
    }),
  )
  const insideLabel = (element: Element) => {
    for (let parent = element.parentNode; parent && isElement(parent as Node);) {
      if ((parent as Element).tagName === 'label') return true
      parent = (parent as Element).parentNode
    }
    return false
  }
  const viewport = meta('viewport')
  const viewportContent = (viewport && attr(viewport, 'content')?.toLowerCase()) ?? ''
  const maximumScale = Number(/maximum-scale\s*=\s*([\d.]+)/.exec(viewportContent)?.[1] ?? NaN)
  const description = meta('description')
  const robots = `${(meta('robots') && attr(meta('robots')!, 'content')) ?? ''} ${header('x-robots-tag')}`
  const canonical = byTag('link').filter((element) =>
    (attr(element, 'rel') ?? '').toLowerCase().split(/\s+/).includes('canonical'),
  )
  const charset =
    byTag('meta').some(
      (element) =>
        attr(element, 'charset') !== undefined ||
        /charset\s*=/i.test(
          attr(element, 'http-equiv')?.toLowerCase() === 'content-type'
            ? (attr(element, 'content') ?? '')
            : '',
        ),
    ) || /charset\s*=/i.test(header('content-type'))
  const named = (element: Element) => hasName(element, byID)

  return [
    audit(
      'document-title',
      'Document has a <title> element',
      ['accessibility', 'seo'],
      !textOf(byTag('title')[0]),
      true,
      () => 'The page has no <title> element, or it is empty.',
    ),
    audit(
      'html-has-lang',
      '<html> element has a [lang] attribute',
      ['accessibility'],
      !lang,
      true,
      () => 'The <html> element has no lang attribute.',
    ),
    audit(
      'html-lang-valid',
      '<html> element has a valid value for its [lang] attribute',
      ['accessibility'],
      !/^[a-z]{2,3}(-[a-z\d]{1,8})*$/i.test(lang),
      !!lang,
      () => `"${lang.slice(0, 40)}" is not a valid language tag.`,
    ),
    audit(
      'image-alt',
      'Image elements have [alt] attributes',
      ['accessibility'],
      images.filter((element) => attr(element, 'alt') === undefined),
      images.length > 0,
      (failing) =>
        `${failing.length} image(s) have no alt attribute: ${examples(failing, (element) => attr(element, 'src')?.slice(0, 80) ?? '<img>')}.`,
    ),
    audit(
      'link-name',
      'Links have a discernible name',
      ['accessibility'],
      links.filter((element) => !named(element)),
      links.length > 0,
      (failing) =>
        `${failing.length} link(s) have no text or accessible name: ${examples(failing, tag)}.`,
    ),
    audit(
      'button-name',
      'Buttons have an accessible name',
      ['accessibility'],
      buttons.filter((element) => !named(element) && !attr(element, 'value')?.trim()),
      buttons.length > 0,
      (failing) =>
        `${failing.length} button(s) have no accessible name: ${examples(failing, tag)}.`,
    ),
    audit(
      'label',
      'Form elements have associated labels',
      ['accessibility'],
      fields.filter((element) => {
        const id = attr(element, 'id')
        return (
          !(id && labelFor.has(id)) &&
          !insideLabel(element) &&
          !attr(element, 'aria-label')?.trim() &&
          !attr(element, 'aria-labelledby')?.trim() &&
          !attr(element, 'title')?.trim()
        )
      }),
      fields.length > 0,
      (failing) => `${failing.length} form field(s) have no label: ${examples(failing, tag)}.`,
    ),
    audit(
      'meta-viewport',
      '[user-scalable="no"] is not used and [maximum-scale] is at least 5',
      ['accessibility'],
      /user-scalable\s*=\s*(no|0)\b/.test(viewportContent) || maximumScale < 5,
      !!viewport,
      () => `The viewport "${viewportContent.slice(0, 80)}" stops users from zooming.`,
    ),
    audit(
      'meta-description',
      'Document has a meta description',
      ['seo'],
      !(description && attr(description, 'content')?.trim()),
      true,
      () => 'The page has no <meta name="description"> with content.',
    ),
    audit(
      'http-status-code',
      'Page has a successful HTTP status code',
      ['seo'],
      request.statusCode < 200 || request.statusCode >= 400,
      true,
      () => `The page returned HTTP ${request.statusCode}.`,
    ),
    audit(
      'link-text',
      'Links have descriptive text',
      ['seo'],
      links.filter((element) => GENERIC_LINK_TEXT.has(textOf(element).toLowerCase())),
      links.some((element) => !!textOf(element)),
      (failing) =>
        `${failing.length} link(s) use generic text: ${examples(failing, (element) => `"${textOf(element)}"`)}.`,
    ),
    audit(
      'crawlable-anchors',
      'Links are crawlable',
      ['seo'],
      anchors.filter((element) => {
        const href = attr(element, 'href')
        return href === undefined
          ? attr(element, 'onclick') !== undefined
          : /^\s*javascript:/i.test(href)
      }),
      anchors.length > 0,
      (failing) => `${failing.length} link(s) have no crawlable href: ${examples(failing, tag)}.`,
    ),
    audit(
      'is-crawlable',
      'Page isn\u2019t blocked from indexing',
      ['seo'],
      /\b(noindex|none)\b/i.test(robots),
      true,
      () => 'A robots meta tag or X-Robots-Tag header blocks indexing.',
    ),
    audit(
      'canonical',
      'Document has a valid rel=canonical',
      ['seo'],
      canonical.length > 1 ||
        canonical.some((element) => !URL.canParse(attr(element, 'href') ?? '', request.url)),
      canonical.length > 0,
      () =>
        canonical.length > 1
          ? 'The page declares more than one canonical URL.'
          : 'The canonical URL is not valid.',
    ),
    audit(
      'doctype',
      'Page has the HTML doctype',
      ['best-practices'],
      document.mode !== 'no-quirks',
      true,
      () => 'The page has no <!DOCTYPE html>, so browsers render it in quirks mode.',
    ),
    audit(
      'charset',
      'Properly defines charset',
      ['best-practices'],
      !charset,
      true,
      () => 'Neither a <meta charset> nor the Content-Type header declares a character set.',
    ),
    audit(
      'viewport',
      'Has a <meta name="viewport"> tag with width or initial-scale',
      ['best-practices'],
      !/\b(width|initial-scale)\s*=/.test(viewportContent),
      true,
      () => 'The page has no viewport meta tag with width or initial-scale.',
    ),
  ]
}

/**
 * Static checks modeled on Lighthouse audits, run on the HTML source a preview saved. Nothing
 * runs, so audits that need layout, scripts, contrast or a console are not included. A category
 * scores the share of its applicable audits that passed, or null when none apply.
 */
export function auditPreview(request: AuditSource) {
  const mime = (
    request.responseHeaders.find((item) => item.name.toLowerCase() === 'content-type')?.value ?? ''
  )
    .toLowerCase()
    .split(';')[0]
    .trim()
  if (mime !== 'text/html') return 'not_html' as const
  if (request.body.state !== 'text') return 'no_source' as const
  const results = audits(request, request.body.text)
  const scores = CATEGORIES.map(({ id, title }) => {
    const applicable = results.filter(
      (audit) => audit.categories.includes(id) && audit.passed !== null,
    )
    const passed = applicable.filter((audit) => audit.passed).length
    return {
      id,
      title,
      score: applicable.length ? Math.round((passed / applicable.length) * 100) / 100 : null,
    }
  })
  const failures = results
    .filter((audit) => audit.passed === false)
    .map(({ id, title, detail }) => ({ id, title, description: detail }))
  if (request.body.truncated)
    failures.push({
      id: 'osb-partial-source',
      title: 'Only part of the page was audited',
      description:
        'The preview keeps the first 8,192 characters of the response; later elements were not checked.',
    })
  return { scores, failures }
}
