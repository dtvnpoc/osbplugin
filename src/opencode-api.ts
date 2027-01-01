import type { Plugin } from '@opencode/plugin'
import { access, mkdir, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ownServer } from './sync-auth.js'
import { locateGuiManifest, readGuiBundle, type PluginSource } from './plugin-gui.js'
import { AUTO_APPROVE_KEY, autoApproveOn, rootSession } from './auto-approve.js'
import { transferHandlers } from './transfer.js'
import { isPinnedOsbPlugin, outdatedTargets, selfUpdate } from './plugin-update.js'
import { PLUGIN_VERSION } from './version.js'

// Maps the manager's RPC allowlist onto the OpenCode V2 plugin context.
// Every handler validates its own params and returns a compact, plain-JSON
// projection so responses stay well under the WebSocket frame limit.

type Context = Plugin.Context
type Params = Record<string, unknown>
type Handler = (ctx: Context, params: Params) => Promise<unknown>

type SessionInfo = Awaited<ReturnType<Context['session']['get']>>
type SessionMessage = Awaited<ReturnType<Context['session']['context']>>[number]

const MAX_MESSAGES = 200
const MAX_TEXT = 32 * 1024
const MAX_TOOL_OUTPUT = 4 * 1024
const ID_LENGTH = 256
/** Images the manager can preview from a user message. */
const MAX_ATTACHMENT_BYTES = 1024 * 1024
const PREVIEW_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export type RemoteGoal = {
  objective: string
  status: 'active' | 'paused' | 'complete'
  reason?: string
  rounds: number
  maxRounds: number
  updatedAt: number
}

async function readGoal(ctx: Context, params: Params): Promise<RemoteGoal | null> {
  const directory = await sessionDirectory(ctx, params)
  const reply = await localRequest<{ output?: unknown }>('POST', '/api/rpc/opencode.goal/get', {
    directory,
    body: { input: { sessionID: sessionID(params) } },
  })
  const goal = reply?.output as Partial<Record<keyof RemoteGoal, unknown>> | null | undefined
  if (!goal || typeof goal !== 'object' || typeof goal.objective !== 'string') return null
  const status = goal.status
  if (status !== 'active' && status !== 'paused' && status !== 'complete') return null
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
  return {
    objective: truncate(goal.objective, 4000),
    status,
    ...(typeof goal.reason === 'string' && goal.reason
      ? { reason: truncate(goal.reason, 2000) }
      : {}),
    rounds: count(goal.rounds),
    maxRounds: count(goal.maxRounds),
    updatedAt: count(goal.updatedAt),
  }
}

const TITLE_PROMPT =
  'Write a short title (at most 6 words) for this conversation. ' +
  'Reply with the title only, without quotes or punctuation at the end.'

export type RemoteProject = {
  id: string
  name: string
  directory: string
}

export type RemoteSessionSummary = {
  id: string
  title: string
  directory: string
  updated: number
  busy: boolean
}

export type RemoteSession = RemoteSessionSummary & {
  idleAt?: number
  viewedAt?: number
  agent: string | null
  model: { providerID: string; id: string; variant?: string } | null
  cost: number
  tokens: {
    input: number
    output: number
    reasoning: number
    cacheRead: number
    cacheWrite: number
  }
}

export type RemoteToolCall = {
  id: string
  name: string
  status: 'streaming' | 'running' | 'completed' | 'error'
  title: string
  output: string
  error?: string
  /** Short scalar inputs (path, command, pattern...), for a readable header. */
  input?: Record<string, string | number | boolean>
  /** Unified diff for edit/write tools, from the tool's metadata. */
  diff?: string
  exit?: number
}

export type RemoteMessage = {
  id: string
  role: 'user' | 'assistant' | 'synthetic' | 'system' | 'shell' | 'skill' | 'compaction'
  time: number
  text: string
  reasoning?: string
  tools?: RemoteToolCall[]
  agent?: string
  model?: string
  error?: string
  pending?: boolean
  /** User attachments, in order; fetch one with `sessions.attachment`. */
  files?: { name: string; mime: string }[]
}

export type RemotePermission = {
  id: string
  /** The session that asked: the open one or one of its subagents. */
  sessionID: string
  action: string
  resources: string[]
  message?: string
}

export type RemoteFormField = {
  key: string
  type: 'string' | 'number' | 'integer' | 'boolean' | 'multiselect' | 'external'
  title?: string
  description?: string
  required?: boolean
  placeholder?: string
  options?: { value: string; label: string; description?: string }[]
  /** Options are suggestions; a typed answer is allowed too. */
  custom?: boolean
  default?: string | number | boolean | string[]
}

export type RemoteForm = {
  id: string
  title: string
  fields: RemoteFormField[]
}

// ---------------------------------------------------------------------------
// Parameter helpers
// ---------------------------------------------------------------------------

function requiredText(params: Params, key: string, maxLength: number): string {
  const value = params[key]
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new Error(`Invalid ${key}`)
  }
  return value
}

function optionalText(params: Params, key: string, maxLength: number): string | undefined {
  if (params[key] === undefined || params[key] === null) {
    return undefined
  }
  return requiredText(params, key, maxLength)
}

function sessionID(params: Params): string {
  return requiredText(params, 'sessionID', ID_LENGTH)
}

const SELF_ID = 'osbplugin'

function pluginID(params: Params, key: string): string {
  const value = requiredText(params, key, 64)
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value) || value === SELF_ID) {
    throw new Error(`Invalid ${key}`)
  }
  return value
}

function describeError(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    const message = record.message ?? record.reason ?? record._tag
    if (typeof message === 'string' && message) {
      return message.slice(0, 500)
    }
  }
  return 'Plugin call failed'
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value
  }
  return `${value.slice(0, maxLength)}\n… (truncated)`
}

function projectName(directory: string): string {
  return directory.split(/[\\/]/).filter(Boolean).at(-1) ?? directory
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

function isBusy(session: SessionInfo): boolean {
  const { busy, idle } = session.time
  return busy !== undefined && (idle === undefined || busy > idle)
}

function summarizeSession(
  session: SessionInfo,
  directory = session.location.directory,
): RemoteSessionSummary {
  return {
    id: session.id,
    title: session.title ?? 'Untitled',
    directory,
    updated: session.time.updated,
    busy: isBusy(session),
  }
}

function describeSession(
  session: SessionInfo,
  directory = session.location.directory,
): RemoteSession {
  return {
    ...summarizeSession(session, directory),
    idleAt: session.time.idle,
    viewedAt: session.time.viewed,
    agent: session.agent ?? null,
    model: session.model
      ? {
          providerID: session.model.providerID,
          id: session.model.id,
          ...(session.model.variant ? { variant: session.model.variant } : {}),
        }
      : null,
    cost: session.cost,
    tokens: {
      input: session.tokens.input,
      output: session.tokens.output,
      reasoning: session.tokens.reasoning,
      cacheRead: session.tokens.cache.read,
      cacheWrite: session.tokens.cache.write,
    },
  }
}

const TITLE_KEYS = [
  'description',
  'command',
  'filePath',
  'path',
  'pattern',
  'url',
  'query',
  'id',
  'name',
  'agent',
]

function toolTitle(input: unknown): string {
  if (typeof input === 'string') {
    return truncate(input, 120)
  }
  if (!input || typeof input !== 'object') {
    return ''
  }

  const record = input as Record<string, unknown>
  for (const key of TITLE_KEYS) {
    if (typeof record[key] === 'string' && record[key]) {
      return truncate(record[key] as string, 200)
    }
  }
  return ''
}

/** Scalar inputs only, each bounded, so a tool row never shows raw JSON. */
function toolInput(input: unknown): Record<string, string | number | boolean> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const out: Record<string, string | number | boolean> = {}
  let count = 0
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (count >= 8 || key.length > 64) break
    if (typeof value === 'string') out[key] = truncate(value, key === 'command' ? 2000 : 400)
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value
    else continue
    count++
  }
  return count ? out : undefined
}

function toolDiff(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined
  const record = metadata as { diff?: unknown; files?: unknown }
  if (typeof record.diff === 'string') return truncate(record.diff, MAX_TOOL_OUTPUT * 4)
  if (Array.isArray(record.files)) {
    const patches = record.files
      .map((f: { patch?: unknown }) => (typeof f?.patch === 'string' ? f.patch : ''))
      .filter(Boolean)
      .join('\n')
    return patches ? truncate(patches, MAX_TOOL_OUTPUT * 4) : undefined
  }
  return undefined
}

type ToolPart = Extract<
  Extract<SessionMessage, { type: 'assistant' }>['content'][number],
  { type: 'tool' }
>

function toolOutput(content: unknown): string {
  if (!Array.isArray(content)) {
    return ''
  }
  const text = content
    .map((part: { type?: string; text?: string; name?: string | null; uri?: string }) => {
      if (part.type === 'text' && typeof part.text === 'string') {
        return part.text
      }
      if (part.type === 'file') {
        return `[file: ${part.name ?? part.uri ?? 'attachment'}]`
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
  return truncate(text, MAX_TOOL_OUTPUT)
}

function projectTool(part: ToolPart): RemoteToolCall {
  const state = part.state
  const tool: RemoteToolCall = {
    id: part.id,
    name: part.name,
    status: state.status,
    title: toolTitle(state.input),
    output: 'content' in state ? toolOutput(state.content) : '',
  }
  const input = toolInput(state.input)
  if (input) tool.input = input
  const metadata = 'metadata' in state ? (state as { metadata?: unknown }).metadata : undefined
  const diff = toolDiff(metadata)
  if (diff) tool.diff = diff
  const exit = (metadata as { exit?: unknown } | undefined)?.exit
  if (typeof exit === 'number') tool.exit = exit
  if (state.status === 'error') {
    tool.error = state.error.message
  }
  return tool
}

function projectMessage(message: SessionMessage): RemoteMessage | null {
  const base = { id: message.id, time: message.time.created }

  switch (message.type) {
    case 'user': {
      const attached = (message.files ?? []).map((file) => ({
        name: truncate(file.name ?? file.mime, 256),
        mime: file.mime.slice(0, 128),
      }))
      // Older managers only read the text, so the file lines stay in it.
      const lines = attached.map((file) => `[file: ${file.name}]`)
      return {
        ...base,
        role: 'user',
        text: truncate([message.text, ...lines].filter(Boolean).join('\n'), MAX_TEXT),
        ...(attached.length ? { files: attached.slice(0, 20) } : {}),
      }
    }

    case 'assistant': {
      const text: string[] = []
      const reasoning: string[] = []
      const tools: RemoteToolCall[] = []

      for (const part of message.content) {
        if (part.type === 'text') {
          text.push(part.text)
        } else if (part.type === 'reasoning') {
          reasoning.push(part.text)
        } else if (part.type === 'tool') {
          tools.push(projectTool(part))
        }
      }

      const projected: RemoteMessage = {
        ...base,
        role: 'assistant',
        text: truncate(text.join('\n\n'), MAX_TEXT),
        agent: message.agent,
        model: `${message.model.providerID}/${message.model.id}`,
        pending: message.time.completed === undefined && message.finish === undefined,
      }
      if (reasoning.length > 0) {
        projected.reasoning = truncate(reasoning.join('\n\n'), MAX_TEXT)
      }
      if (tools.length > 0) {
        projected.tools = tools
      }
      if (message.error) {
        projected.error = message.error.message
      }
      return projected
    }

    case 'synthetic':
    case 'system':
      // OpenCode hides these from transcripts unless they carry a description.
      return message.description
        ? { ...base, role: message.type, text: truncate(message.description, MAX_TEXT) }
        : null

    case 'skill':
      return { ...base, role: 'skill', text: `Loaded skill ${message.name}` }

    case 'shell': {
      const output = message.output?.output ?? ''
      return {
        ...base,
        role: 'shell',
        text: truncate(`$ ${message.command}\n${output}`, MAX_TEXT),
        pending: message.status === 'running',
      }
    }

    case 'compaction': {
      if (message.status === 'failed') {
        return { ...base, role: 'compaction', text: '', error: message.error.message }
      }
      return {
        ...base,
        role: 'compaction',
        text: truncate(message.summary, MAX_TEXT),
        pending: message.status === 'running',
      }
    }

    case 'idle':
      return message.outcome === 'failed' && message.error
        ? { ...base, role: 'system', text: '', error: message.error.message }
        : null

    default:
      return null
  }
}

type FormInfo = Awaited<ReturnType<Context['session']['form']['list']>>[number]
type FormFieldInfo = FormInfo['fields'][number]

function projectField(field: FormFieldInfo): RemoteFormField | null {
  if ('hidden' in field && field.hidden) {
    return null
  }

  const projected: RemoteFormField = {
    key: field.key,
    type: field.type,
    ...(field.title ? { title: field.title } : {}),
  }

  if (field.type === 'external') {
    projected.description = [field.description, field.url].filter(Boolean).join('\n')
    return projected
  }

  if (field.description) {
    projected.description = field.description
  }
  if (field.required) {
    projected.required = true
  }

  switch (field.type) {
    case 'string':
      if (field.placeholder) {
        projected.placeholder = field.placeholder
      }
      if (field.options) {
        projected.options = field.options
      }
      if (field.custom) {
        projected.custom = true
      }
      if (field.default !== undefined) {
        projected.default = field.default
      }
      break
    case 'number':
    case 'integer': {
      const value = finiteNumber(field.default)
      if (value !== undefined) {
        projected.default = value
      }
      break
    }
    case 'boolean':
      if (field.default !== undefined) {
        projected.default = field.default
      }
      break
    case 'multiselect':
      projected.options = field.options
      if (field.default) {
        projected.default = field.default
      }
      break
  }

  return projected
}

function projectForm(form: FormInfo): RemoteForm {
  return {
    id: form.id,
    title: form.title,
    fields: form.fields
      .map(projectField)
      .filter((field): field is RemoteFormField => field !== null),
  }
}

function formAnswer(params: Params): Record<string, string | number | boolean | string[]> {
  const answer = params.answer
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
    throw new Error('Invalid answer')
  }

  const result: Record<string, string | number | boolean | string[]> = {}
  for (const [key, value] of Object.entries(answer)) {
    const valid =
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      finiteNumber(value) !== undefined ||
      (Array.isArray(value) && value.every((item) => typeof item === 'string'))
    if (!valid) {
      throw new Error(`Invalid answer for ${key}`)
    }
    result[key] = value as string | number | boolean | string[]
  }
  return result
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function generateTitle(ctx: Context, id: string): Promise<string> {
  const generated = await ctx.session.generate({ sessionID: id, prompt: TITLE_PROMPT })
  const title = generated.text
    .trim()
    .split('\n')[0]
    ?.replace(/^["']|["'.]$/g, '')
    .trim()
  if (!title) {
    throw new Error('Could not generate a title')
  }
  return title.slice(0, 120)
}

// Global inventory endpoints are not exposed by the location-bound plugin SDK.
// Only call the authenticated server running this plugin, never a remote URL.
export async function localGet<T>(path: string, directory?: string): Promise<T> {
  const { origin, password } = await ownServer()
  const response = await fetch(origin + path, {
    headers: {
      Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
      ...(directory ? { 'x-opencode-directory': directory } : {}),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error(`Local OpenCode request failed (${response.status})`)
  return response.json() as Promise<T>
}

/** OpenCode's plugin update check (not in the plugin context): global package plugins. */
async function pluginCheck(): Promise<{ data: Parameters<typeof outdatedTargets>[0] }> {
  return (await localRequest<{ data: Parameters<typeof outdatedTargets>[0] }>('POST', '/api/plugin/check', { body: {}, timeout: 60_000 })) ?? { data: [] }
}

async function localRequest<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  options: { directory?: string; body?: unknown; timeout?: number } = {},
): Promise<T | undefined> {
  const { origin, password } = await ownServer()
  const response = await fetch(origin + path, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
      ...(options.directory ? { 'x-opencode-directory': options.directory } : {}),
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeout ?? 15000),
  })
  if (!response.ok) throw new Error(`Local OpenCode request failed (${response.status})`)
  return response.status === 204 ? undefined : ((await response.json()) as T)
}

type PendingPermission = {
  id: string
  sessionID: string
  action: string
  resources: string[]
  message?: string
}

/**
 * Requests waiting in a session and in its subagents (at any depth). OpenCode
 * files a subagent's request under the subagent's own session, so a list of
 * the open session alone misses it and the subagent waits forever.
 */
export async function treePermissions(ctx: Context, id: string): Promise<RemotePermission[]> {
  const project = (request: PendingPermission): RemotePermission => ({
    id: request.id,
    sessionID: request.sessionID,
    action: request.action,
    resources: request.resources.slice(0, 50),
    ...(request.message ? { message: request.message.slice(0, 2000) } : {}),
  })
  let pending: PendingPermission[]
  try {
    const directory = await sessionDirectory(ctx, { sessionID: id }).catch(() => undefined)
    pending =
      (await localGet<{ data?: PendingPermission[] }>('/api/permission/request', directory)).data ??
      []
  } catch {
    // Older servers: the open session only.
    const own = await ctx.permission.list({ sessionID: id })
    return own.map((request) => project(request as unknown as PendingPermission))
  }
  const parents = new Map<string, string | undefined>()
  const inTree = async (session: string): Promise<boolean> => {
    let current: string | undefined = session
    for (let depth = 0; current && depth < 16; depth++) {
      if (current === id) return true
      if (!parents.has(current)) {
        const info = await ctx.session.get({ sessionID: current }).catch(() => undefined)
        parents.set(current, info?.parentID)
      }
      current = parents.get(current)
    }
    return false
  }
  const mine: RemotePermission[] = []
  for (const request of pending.slice(0, 500)) {
    if (typeof request?.id !== 'string' || typeof request.sessionID !== 'string') continue
    if (await inTree(request.sessionID)) mine.push(project(request))
  }
  return mine
}

/** The folder a session runs in, by id (used by the events socket). */
export async function sessionLocation(ctx: Context, id: string): Promise<string | undefined> {
  return sessionDirectory(ctx, { sessionID: id })
}

/** The directory a session runs in, so location-scoped calls hit its project. */
async function sessionDirectory(ctx: Context, params: Params): Promise<string> {
  const info = await ctx.session.get({ sessionID: sessionID(params) })
  return (
    (info as unknown as { location?: { directory?: string }; directory?: string }).location
      ?.directory ??
    (info as unknown as { directory?: string }).directory ??
    ctx.location.directory
  )
}

type Mention = { start: number; end: number; text: string }
/** Validates `[{..., start, end}]` mentions that must point at `@token` in text. */
function mentions<T>(
  params: Params,
  key: string,
  text: string,
  build: (item: Record<string, unknown>, mention: Mention) => T,
): T[] | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 20) throw new Error(`Invalid ${key}`)
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new Error(`Invalid ${key}`)
    const { start, end } = item as Record<string, unknown>
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      (start as number) < 0 ||
      (end as number) <= (start as number) ||
      (end as number) > text.length ||
      text[start as number] !== '@'
    )
      throw new Error(`Invalid ${key} mention`)
    const mention = {
      start: start as number,
      end: end as number,
      text: text.slice(start as number, end as number),
    }
    return build(item as Record<string, unknown>, mention)
  })
}

const MAX_DIR_ENTRIES = 1000
const WINDOWS_SYSTEM_DIRS = new Set(['$recycle.bin', 'system volume information'])

/** An absolute folder path on this computer, for `fs.dirs` and `fs.mkdir`. */
function absoluteDirectory(params: Params): string {
  const path = requiredText(params, 'path', 4096)
  if (!isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path))
    throw new Error('Expected an absolute directory on this computer')
  return path
}

/** Drive roots on Windows (only those that exist), `/` elsewhere. */
async function fileSystemRoots(): Promise<string[]> {
  if (process.platform !== 'win32') return ['/']
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => `${letter}:\\`)
  const found = await Promise.allSettled(
    letters.map((root) =>
      Promise.race([
        access(root).then(() => root),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('slow')), 1500)),
      ]),
    ),
  )
  return found.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
}

/** A path relative to the session folder; refuses absolute paths and `..`. */
function relativePath(params: Params, key: string, required: boolean): string {
  const value = required ? requiredText(params, key, 4096) : (optionalText(params, key, 4096) ?? '')
  const parts = value.split(/[\\/]+/).filter((part) => part && part !== '.')
  if (
    isAbsolute(value) ||
    /^[a-zA-Z]:/.test(value) ||
    /^[\\/]/.test(value) ||
    (process.platform === 'win32' && parts.some((part) => part.includes(':'))) ||
    parts.includes('..') ||
    /[\x00-\x1f]/.test(value)
  )
    throw new Error('Expected a path inside the session folder')
  return parts.join('/')
}

/** Resolves a relative path and refuses symlinks that leave the session folder. */
async function insideSession(directory: string, path: string): Promise<string> {
  const root = await realpath(directory)
  const full = resolve(root, path)
  const real = await realpath(full)
  const rel = relative(root, real)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error('Path leaves the session folder')
  return real
}

type FileDiff = {
  file: string
  status: string
  additions: number
  deletions: number
  patch: string
  more?: boolean
}
const MAX_PATCH = 256 * 1024
const MAX_DIFF_BYTES = 1536 * 1024

function trimDiffs(diffs: FileDiff[] | undefined) {
  const result: FileDiff[] = []
  let remaining = MAX_DIFF_BYTES
  for (const { file, status, additions, deletions, patch, more } of (diffs ?? []).slice(0, 200)) {
    const entry = { file, status, additions, deletions, patch: '', more: true }
    const metadata = Buffer.byteLength(JSON.stringify(entry)) + 1
    if (metadata > remaining) break
    const budget = Math.min(MAX_PATCH, remaining - metadata)
    // JSON escapes may expand the payload well beyond its string length.
    let low = 0
    let high = Math.min(patch.length, budget)
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (Buffer.byteLength(JSON.stringify(patch.slice(0, mid))) - 2 <= budget) low = mid
      else high = mid - 1
    }
    // Avoid truncating between the UTF-16 halves of a code point.
    const last = patch.charCodeAt(low - 1)
    if (low < patch.length && last >= 0xd800 && last <= 0xdbff) low--
    entry.patch = patch.slice(0, low)
    entry.more = Boolean(more || low < patch.length)
    remaining -= Buffer.byteLength(JSON.stringify(entry)) + 1
    result.push(entry)
  }
  return result
}

const ATTACHMENT_MIME = /^(image\/[a-z0-9.+-]+|text\/[a-z0-9.+-]+|application\/(pdf|json))$/
// Must fit with the prompt in one 2 MiB socket message (as base64).
const MAX_ATTACHMENTS_BYTES = 1400 * 1024
function attachments(params: Params, text: string) {
  const value = params.attachments
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 10) throw new Error('Invalid attachments')
  let total = 0
  return value.map((item) => {
    const { name, mime, data } = (item ?? {}) as Record<string, unknown>
    if (
      typeof name !== 'string' ||
      !name ||
      name.length > 256 ||
      typeof mime !== 'string' ||
      !ATTACHMENT_MIME.test(mime) ||
      typeof data !== 'string' ||
      !data ||
      data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
    )
      throw new Error('Invalid attachment')
    total += (data.length * 3) / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
    if (total > MAX_ATTACHMENTS_BYTES) throw new Error('Attachments exceed 1.4 MiB')
    const { start, end } = (item ?? {}) as Record<string, unknown>
    // Optional inline `@name` token, like OpenCode Desktop's pasted images.
    let mention: Mention | undefined
    if (start !== undefined || end !== undefined) {
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        (start as number) < 0 ||
        (end as number) <= (start as number) ||
        (end as number) > text.length ||
        text[start as number] !== '@'
      )
        throw new Error('Invalid attachment mention')
      mention = {
        start: start as number,
        end: end as number,
        text: text.slice(start as number, end as number),
      }
    }
    return { uri: `data:${mime};base64,${data}`, name, ...(mention ? { mention } : {}) }
  })
}

const sessionPath = (params: Params, suffix = '') =>
  `/api/session/${encodeURIComponent(sessionID(params))}${suffix}`

async function sessionPage(ctx: Context, params: Params) {
  const directory = optionalText(params, 'directory', 4096)
  const search = optionalText(params, 'query', 512)
  const cursor = optionalText(params, 'cursor', 4096)
  const page = await ctx.session.list({
    directory,
    search,
    cursor,
    archived: false,
    limit: 100,
    order: 'desc',
  })
  const matches = (session: SessionInfo) => !session.parentID && session.time.archived === undefined
  const sessions = page.data.filter(matches).map((session) => summarizeSession(session))
  // Include active sessions outside the recent page. The live status endpoint
  // is authoritative even if persisted busy/idle timestamps are stale.
  if (!cursor) {
    const active = await localGet<{ data: Record<string, unknown> }>('/api/session/active').catch(
      () => null,
    )
    if (active) {
      for (const session of sessions) session.busy = Object.hasOwn(active.data, session.id)
      const listed = new Set(sessions.map((s) => s.id))
      const extra = await Promise.allSettled(
        Object.keys(active.data)
          .filter((id) => !listed.has(id))
          .slice(0, 200)
          .map((sessionID) => ctx.session.get({ sessionID })),
      )
      for (const entry of extra) {
        if (entry.status !== 'fulfilled' || !matches(entry.value)) continue
        const session = summarizeSession(entry.value)
        if (directory && session.directory !== directory) continue
        if (search && !session.title.toLowerCase().includes(search.toLowerCase())) continue
        sessions.push({ ...session, busy: true })
      }
    }
  }
  return { sessions, next: page.data.length === 100 ? (page.cursor.next ?? null) : null }
}

/* ---------- generic passthrough to OpenCode's HTTP API ---------- */

// Pairing hands out full access to this server, auth links and heap dumps are
// not for remote use; streams and sockets need a live connection instead.
// The bridge's own RPC (authorize) would enroll a second client.
const BLOCKED_API = [
  /^\/api\/experimental\/voice\/session\/?$/,
  /^\/api\/pair(\/|$)/,
  /^\/auth\//,
  /^\/api\/debug\//,
  /^\/api\/rpc\/osbplugin(\/|$)/,
]
const STREAMING_API = [
  /^\/api\/event$/,
  /^\/api\/(?:experimental\/persistent-pty|pty)\/[^/]+\/connect$/,
  /^\/api\/experimental\/session\/[^/]+\/log$/,
  /^\/api\/experimental\/browser\/tunnel$/,
]
const MAX_API_RESPONSE = 1536 * 1024

function apiPath(params: Params): string {
  const path = requiredText(params, 'path', 2048)
  // Validate decoded segments as well: URL normalization must not change the route
  // that the policy checked. Preserve the original encoding for the actual call.
  const segments = path.split('/').map((part) => {
    try {
      return decodeURIComponent(part)
    } catch {
      throw new Error('Invalid API path')
    }
  })
  const decoded = segments.join('/')
  if (
    !path.startsWith('/api/') ||
    path.includes('?') ||
    path.includes('#') ||
    path.includes('\\') ||
    /[\x00-\x20]/.test(path) ||
    segments.some((part) => part === '..' || part === '.' || /[\\/?#\x00-\x1f]/.test(part))
  )
    throw new Error('Invalid API path')
  if (BLOCKED_API.some((re) => re.test(decoded)))
    throw new Error('This API is not available remotely')
  if (STREAMING_API.some((re) => re.test(decoded)))
    throw new Error('This API needs a live connection')
  return path
}

function apiQuery(params: Params): string {
  const value = params.query
  if (value === undefined) return ''
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid query')
  const query = new URLSearchParams()
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    for (const one of Array.isArray(item) ? item : [item]) {
      if (typeof one !== 'string' && typeof one !== 'number' && typeof one !== 'boolean')
        throw new Error('Invalid query')
      query.append(key, String(one))
    }
  }
  const text = query.toString()
  return text ? `?${text}` : ''
}

async function apiRequest(params: Params) {
  const method = params.method
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method as string))
    throw new Error('Invalid method')
  const path = apiPath(params)
  const directory = optionalText(params, 'directory', 4096)
  if (directory && !isAbsolute(directory)) throw new Error('Expected an absolute directory')
  const { origin, password } = await ownServer()
  const hasBody = params.body !== undefined && method !== 'GET'
  const response = await fetch(origin + path + apiQuery(params), {
    method: method as string,
    headers: {
      Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
      ...(directory ? { 'x-opencode-directory': directory } : {}),
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(hasBody ? { body: JSON.stringify(params.body) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(110_000),
  })
  const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim()
  if (mime === 'text/event-stream') {
    await response.body?.cancel()
    throw new Error('This API needs a live connection')
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  const truncated = bytes.length > MAX_API_RESPONSE
  const body = truncated ? bytes.subarray(0, MAX_API_RESPONSE) : bytes
  const base = {
    status: response.status,
    ...(mime ? { mime } : {}),
    ...(truncated ? { truncated } : {}),
  }
  if (!body.length) return base
  if (mime === 'application/json' && !truncated) {
    try {
      return { ...base, data: JSON.parse(body.toString('utf8')) }
    } catch {
      // fall through to text
    }
  }
  if (
    /^(text\/|application\/(json|xml|javascript))/.test(mime) ||
    (!mime && !body.subarray(0, 8192).includes(0))
  )
    return { ...base, text: body.toString('utf8') }
  return { ...base, base64: body.toString('base64') }
}

const handlers: Record<string, Handler> = {
  ...transferHandlers,
  async 'api.request'(_ctx, params) {
    return apiRequest(params)
  },

  async 'api.spec'() {
    const { origin, password } = await ownServer()
    const response = await fetch(`${origin}/openapi.json`, {
      headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`Local OpenCode request failed (${response.status})`)
    return response.json()
  },
  async 'projects.list'(ctx) {
    const projects = await localGet<Array<{ id: string; canonical: string; name?: string }>>(
      '/api/project',
    ).catch(() => [])
    const result: RemoteProject[] = projects.map((p) => ({
      id: p.id,
      directory: p.canonical,
      name: p.name || projectName(p.canonical),
    }))
    if (!result.some((p) => p.id === ctx.location.project.id)) {
      result.push({
        id: ctx.location.project.id,
        directory: ctx.location.directory,
        name: projectName(ctx.location.directory),
      })
    }
    return result
  },

  async 'projects.add'(_ctx, params) {
    const path = requiredText(params, 'directory', 4096)
    if (!isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path))
      throw new Error('Expected an absolute directory on this computer')
    if (params.create !== undefined && typeof params.create !== 'boolean')
      throw new Error('Invalid create option')
    const directory = resolve(path)
    if (params.create === true) await mkdir(directory, { recursive: true })
    if (!(await stat(directory)).isDirectory()) throw new Error('Expected a directory')
    const info = await localGet<{ directory: string; project: { id: string; canonical: string } }>(
      '/api/location',
      directory,
    )
    return {
      id: info.project.id,
      directory: info.project.canonical,
      name: projectName(info.project.canonical),
    }
  },

  // Folder browser for "Open project": directories only, anywhere on this computer.
  async 'fs.dirs'(_ctx, params) {
    const path =
      params.path === undefined || params.path === null ? homedir() : absoluteDirectory(params)
    const directory = resolve(path)
    if (!(await stat(directory)).isDirectory()) throw new Error('Expected a directory')
    const parent = dirname(directory)
    const entries: { name: string; path: string; hidden: boolean }[] = []
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (process.platform === 'win32' && WINDOWS_SYSTEM_DIRS.has(entry.name.toLowerCase()))
        continue
      const full = join(directory, entry.name)
      let isDir = entry.isDirectory()
      if (!isDir && entry.isSymbolicLink())
        isDir = await stat(full).then(
          (info) => info.isDirectory(),
          () => false,
        )
      if (isDir) entries.push({ name: entry.name, path: full, hidden: entry.name.startsWith('.') })
    }
    entries.sort(
      (a, b) =>
        Number(a.hidden) - Number(b.hidden) ||
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    )
    return {
      path: directory,
      parent: parent === directory ? null : parent,
      home: homedir(),
      separator: sep,
      roots: await fileSystemRoots(),
      entries: entries.slice(0, MAX_DIR_ENTRIES),
      ...(entries.length > MAX_DIR_ENTRIES ? { truncated: true } : {}),
    }
  },

  async 'fs.mkdir'(_ctx, params) {
    const directory = resolve(absoluteDirectory(params))
    await mkdir(directory, { recursive: true })
    if (!(await stat(directory)).isDirectory()) throw new Error('Expected a directory')
    return { path: directory }
  },

  async 'sessions.list'(ctx) {
    return (await sessionPage(ctx, {})).sessions
  },

  async 'sessions.search'(ctx, params) {
    return sessionPage(ctx, params)
  },

  async 'sessions.get'(ctx, params) {
    const session = await ctx.session.get({ sessionID: sessionID(params) })
    const autoApprove = session.parentID
      ? await rootSession((id) => ctx.session.get({ sessionID: id }), session.id)
          .then(({ root }) => autoApproveOn(root))
          .catch(() => false)
      : autoApproveOn(session)
    return { ...describeSession(session), autoApprove }
  },

  /** Server-side auto-approve for the whole session tree (see auto-approve.ts). */
  async 'sessions.autoApprove'(ctx, params) {
    const on = params.on
    if (typeof on !== 'boolean') throw new Error('Invalid on')
    const id = sessionID(params)
    const { root } = await rootSession((sid) => ctx.session.get({ sessionID: sid }), id)
    // OpenCode replaces the metadata object, so keep the other keys.
    const metadata: Record<string, unknown> = { ...(root.metadata ?? {}) }
    if (on) metadata[AUTO_APPROVE_KEY] = true
    else delete metadata[AUTO_APPROVE_KEY]
    await ctx.session.update({ sessionID: root.id, metadata: metadata as never })
    let approved = 0
    if (on) {
      // What was already waiting gets the answer the hook would give now.
      for (const request of await treePermissions(ctx, root.id)) {
        await ctx.permission
          .reply({ sessionID: request.sessionID, requestID: request.id, decision: 'once' })
          .then(() => approved++)
          .catch(() => undefined)
      }
    }
    return { autoApprove: on, rootID: root.id, approved }
  },

  async 'sessions.create'(ctx, params) {
    const title = optionalText(params, 'title', 256)
    const directory = optionalText(params, 'directory', 4096)
    if (directory && !isAbsolute(directory)) throw new Error('Expected an absolute directory')
    const session = await ctx.session.create({
      title,
      ...(directory ? { location: { directory } } : {}),
    })
    return summarizeSession(session)
  },
  async 'sessions.delete'(ctx, params) {
    await ctx.session.remove({ sessionID: sessionID(params) })
    return {}
  },

  async 'sessions.messages'(ctx, params) {
    const messages = await ctx.session.context({ sessionID: sessionID(params) })
    return messages
      .map(projectMessage)
      .filter((message): message is RemoteMessage => message !== null)
      .slice(-MAX_MESSAGES)
  },

  // One image a user attached, for the manager's thumbnails. Only inline,
  // previewable images of a bounded size; never files referenced by path.
  async 'sessions.attachment'(ctx, params) {
    const messageID = requiredText(params, 'messageID', ID_LENGTH)
    const index = params.index
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= 20) {
      throw new Error('Invalid index')
    }
    const messages = await ctx.session.context({ sessionID: sessionID(params) })
    const message = messages.find((item) => item.id === messageID)
    if (!message || message.type !== 'user') throw new Error('Message not found')
    const file = message.files?.[index]
    if (!file) throw new Error('Attachment not found')
    if (!PREVIEW_MIMES.has(file.mime) || file.source?.type !== 'inline') {
      throw new Error('This attachment has no preview')
    }
    const data = file.data.replace(/^data:[^,]*,/, '')
    if (
      data.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
    ) {
      throw new Error('This attachment is too large to preview')
    }
    return { mime: file.mime, base64: data }
  },

  async 'sessions.prompt'(ctx, params) {
    const delivery = params.delivery
    if (delivery !== undefined && delivery !== 'steer' && delivery !== 'queue') {
      throw new Error('Invalid delivery')
    }
    const text = requiredText(params, 'text', 64 * 1024)
    const attached = attachments(params, text)
    const hasMentions =
      attached.length > 0 || ['files', 'agents', 'skills'].some((key) => params[key] !== undefined)
    if (!hasMentions) {
      const admission = await ctx.session.prompt({
        sessionID: sessionID(params),
        text,
        ...(delivery ? { delivery } : {}),
      })
      return { id: admission.id }
    }
    const directory = await sessionDirectory(ctx, params)
    const files = mentions(params, 'files', text, (item, mention) => {
      const path = typeof item.path === 'string' ? item.path : ''
      if (!path || path.length > 4096 || isAbsolute(path) || path.split(/[\\/]/).includes('..'))
        throw new Error('Invalid file mention')
      return { uri: pathToFileURL(resolve(directory, path)).href, name: path, mention }
    })
    const agents = mentions(params, 'agents', text, (item, mention) => {
      if (typeof item.name !== 'string' || !item.name || item.name.length > 128)
        throw new Error('Invalid agent mention')
      return { name: item.name, mention }
    })
    const skills = mentions(params, 'skills', text, (item, mention) => {
      if (typeof item.id !== 'string' || !item.id || item.id.length > 256)
        throw new Error('Invalid skill mention')
      return { id: item.id, mention }
    })
    const admission = await ctx.session.prompt({
      sessionID: sessionID(params),
      text,
      ...(files?.length || attached.length ? { files: [...(files ?? []), ...attached] } : {}),
      ...(agents?.length ? { agents } : {}),
      ...(skills?.length ? { skills } : {}),
      ...(delivery ? { delivery } : {}),
    } as Parameters<Context['session']['prompt']>[0])
    return { id: admission.id }
  },

  async 'jobs.list'(ctx, params) {
    // Background work of this session and its subagents: shells, subagents, media.
    const query = new URLSearchParams({ sessionID: sessionID(params), descendants: 'true' })
    const directory = await sessionDirectory(ctx, params)
    const page = await localRequest<{ data: Record<string, unknown>[] }>(
      'GET',
      `/api/experimental/job?${query}`,
      { directory },
    )
    return (page?.data ?? []).slice(0, 100).map((job) => {
      const pick = (key: string) =>
        typeof job[key] === 'string' ? (job[key] as string) : undefined
      const time = (job.time ?? {}) as { started?: number; completed?: number }
      return {
        id: pick('id'),
        kind: pick('kind'),
        status: pick('status'),
        sessionID: pick('sessionID'),
        title: truncate(pick('title') ?? pick('description') ?? pick('command') ?? '', 300),
        ...(pick('childSessionID') ? { childSessionID: pick('childSessionID') } : {}),
        ...(pick('agent') ? { agent: pick('agent') } : {}),
        ...(pick('shellID') ? { shellID: pick('shellID') } : {}),
        ...(pick('command') ? { command: truncate(pick('command')!, 2000) } : {}),
        started: typeof time.started === 'number' ? time.started : undefined,
        completed: typeof time.completed === 'number' ? time.completed : undefined,
      }
    })
  },

  async 'jobs.cancel'(ctx, params) {
    const id = requiredText(params, 'jobID', ID_LENGTH)
    const directory = await sessionDirectory(ctx, params)
    await localRequest('POST', `/api/experimental/job/${encodeURIComponent(id)}/cancel`, {
      directory,
      body: {},
    })
    return {}
  },

  async 'sessions.children'(ctx, params) {
    const query = new URLSearchParams({ parentID: sessionID(params), limit: '50', order: 'desc' })
    const page = await localRequest<{ data: SessionInfo[] }>('GET', `/api/session?${query}`)
    return (page?.data ?? []).map((session) => summarizeSession(session))
  },

  async 'sessions.background'(_ctx, params) {
    await localRequest('POST', sessionPath(params, '/background'))
    return {}
  },

  async 'shell.output'(ctx, params) {
    const id = requiredText(params, 'shellID', ID_LENGTH)
    const directory = await sessionDirectory(ctx, params)
    const path = `/api/shell/${encodeURIComponent(id)}`
    const location = new URLSearchParams({ 'location[directory]': directory })
    const info = await localRequest<{ data: { status: string; exit?: number } }>(
      'GET',
      `${path}?${location}`,
      { directory },
    )
    const query = new URLSearchParams(location)
    query.set('limit', '65536')
    const read = (cursor?: number) => {
      if (cursor !== undefined) query.set('cursor', String(cursor))
      return localRequest<{ data: { output: string; size: number } }>(
        'GET',
        `${path}/output?${query}`,
        { directory },
      )
    }
    let page = await read()
    const clipped = (page?.data.size ?? 0) > 65_536
    if (clipped && page) page = await read(page.data.size - 65_536)
    return { ...info?.data, output: page?.data.output ?? '', clipped }
  },

  // OpenCode's own /goal (the built-in opencode.goal plugin): the same goal
  // the TUI and Desktop show, kept going by OpenCode's reviewer.
  async 'goal.get'(ctx, params) {
    return { goal: await readGoal(ctx, params) }
  },

  async 'goal.set'(ctx, params) {
    const id = sessionID(params)
    const action = params.action
    let text: string
    if (action === 'set') text = requiredText(params, 'objective', 4000)
    else if (action === 'pause' || action === 'resume' || action === 'clear') text = action
    else throw new Error('Invalid action')
    if (action !== 'set') {
      // OpenCode's reviewer may have changed the goal since the viewer last
      // looked; an action that is already done is not an error.
      const current = await readGoal(ctx, params)
      const done =
        !current ||
        (action === 'pause' && current.status !== 'active') ||
        (action === 'resume' && current.status !== 'paused')
      if (done) return { goal: current }
    }
    // Changes go through the command, so OpenCode posts the kickoff,
    // resume and clear notes exactly as when the user types /goal.
    await ctx.session.command({ sessionID: id, name: 'goal', text })
    return { goal: await readGoal(ctx, params) }
  },

  async 'sessions.diff'(_ctx, params) {
    const query = new URLSearchParams()
    const from = optionalText(params, 'from', ID_LENGTH)
    const to = optionalText(params, 'to', ID_LENGTH)
    if (from) query.set('from', from)
    if (to) query.set('to', to)
    const page = await localRequest<{ data: FileDiff[] }>(
      'GET',
      sessionPath(params, `/diff${query.size ? `?${query}` : ''}`),
    )
    return trimDiffs(page?.data)
  },

  async 'vcs.status'(ctx, params) {
    const directory = await sessionDirectory(ctx, params)
    const page = await localRequest<{ data: Omit<FileDiff, 'patch'>[] }>('GET', '/api/vcs/status', {
      directory,
    })
    return (page?.data ?? []).slice(0, 1000)
  },

  async 'vcs.diff'(ctx, params) {
    const mode = params.mode ?? 'working'
    if (mode !== 'working' && mode !== 'branch') throw new Error('Invalid mode')
    const directory = await sessionDirectory(ctx, params)
    const page = await localRequest<{ data: FileDiff[] }>(
      'GET',
      `/api/vcs/diff?${new URLSearchParams({ mode })}`,
      { directory },
    )
    return trimDiffs(page?.data)
  },

  async 'fs.list'(ctx, params) {
    const directory = await sessionDirectory(ctx, params)
    const path = relativePath(params, 'path', false)
    await insideSession(directory, path)
    const page = await localRequest<{ data: { path: string; type: 'file' | 'directory' }[] }>(
      'GET',
      `/api/fs/list${path ? `?${new URLSearchParams({ path })}` : ''}`,
      { directory },
    )
    return (page?.data ?? []).slice(0, 500).map((entry) => ({
      name: entry.path.split('/').pop() || entry.path,
      path: entry.path,
      type: entry.type,
    }))
  },

  async 'fs.read'(ctx, params) {
    const directory = await sessionDirectory(ctx, params)
    const path = relativePath(params, 'path', true)
    // insideSession() resolved symlinks and checked the result stays inside.
    const file = await insideSession(directory, path)
    const info = await stat(file)
    if (!info.isFile()) throw new Error('Expected a file')
    const limit = 512 * 1024
    const handle = await open(file, 'r')
    try {
      const buffer = Buffer.alloc(Math.min(info.size, limit))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      const bytes = buffer.subarray(0, bytesRead)
      const binary = bytes.subarray(0, 8192).includes(0)
      return {
        path,
        size: info.size,
        binary,
        ...(binary ? {} : { text: bytes.toString('utf8') }),
        ...(info.size > limit ? { truncated: true } : {}),
      }
    } finally {
      await handle.close()
    }
  },

  async 'sessions.revert.stage'(_ctx, params) {
    await localRequest('POST', sessionPath(params, '/revert/stage'), {
      body: { messageID: requiredText(params, 'messageID', ID_LENGTH) },
    })
    return {}
  },

  async 'sessions.revert.commit'(_ctx, params) {
    await localRequest('POST', sessionPath(params, '/revert/commit'), { body: {} })
    return {}
  },

  async 'sessions.revert.clear'(_ctx, params) {
    await localRequest('DELETE', sessionPath(params, '/revert'))
    return {}
  },

  async 'sessions.fork'(_ctx, params) {
    const before = optionalText(params, 'messageID', ID_LENGTH)
    const forked = await localRequest<{ data: Parameters<typeof summarizeSession>[0] }>(
      'POST',
      sessionPath(params, '/fork'),
      { body: before ? { before } : {} },
    )
    if (!forked?.data) throw new Error('Fork failed')
    return summarizeSession(forked.data)
  },

  async 'sessions.shell'(_ctx, params) {
    await localRequest('POST', sessionPath(params, '/shell'), {
      body: { command: requiredText(params, 'command', 8 * 1024) },
    })
    return {}
  },

  async 'sessions.inbox'(_ctx, params) {
    type Item = {
      id: string
      type: string
      delivery: 'steer' | 'queue'
      time: { created: number }
      payload?: { text?: string }
    }
    const page = await localRequest<{ data: Item[] }>(
      'GET',
      `/api/session/${encodeURIComponent(sessionID(params))}/inbox`,
    )
    return (page?.data ?? []).slice(0, 100).map((item) => ({
      id: item.id,
      type: item.type,
      delivery: item.delivery,
      created: item.time.created,
      ...(typeof item.payload?.text === 'string'
        ? { text: truncate(item.payload.text, 2000) }
        : {}),
    }))
  },

  async 'sessions.inbox.update'(_ctx, params) {
    const delivery = params.delivery
    if (delivery !== 'steer' && delivery !== 'queue') throw new Error('Invalid delivery')
    await localRequest(
      'PATCH',
      `/api/session/${encodeURIComponent(sessionID(params))}/inbox/${encodeURIComponent(requiredText(params, 'inboxID', ID_LENGTH))}`,
      { body: { delivery } },
    )
    return {}
  },

  async 'sessions.inbox.cancel'(_ctx, params) {
    await localRequest(
      'DELETE',
      `/api/session/${encodeURIComponent(sessionID(params))}/inbox/${encodeURIComponent(requiredText(params, 'inboxID', ID_LENGTH))}`,
    )
    return {}
  },

  async 'files.find'(ctx, params) {
    const directory = await sessionDirectory(ctx, params)
    const query = typeof params.query === 'string' ? params.query.slice(0, 256) : ''
    const page = await localRequest<{ data: { path: string; type: 'file' | 'directory' }[] }>(
      'GET',
      `/api/fs/find?${new URLSearchParams({ query, limit: '30' })}`,
      { directory },
    )
    return (page?.data ?? []).slice(0, 30).map((entry) => ({ path: entry.path, type: entry.type }))
  },

  async 'mcp.list'(ctx, params) {
    const directory = await sessionDirectory(ctx, params)
    type Server = { name: string; title?: string; status: { status: string; error?: string } }
    const page = await localRequest<{ data: Server[] }>('GET', '/api/mcp', { directory })
    return (page?.data ?? []).map((server) => ({
      name: server.name,
      ...(server.title ? { title: server.title } : {}),
      status: server.status.status,
      ...(server.status.error ? { error: truncate(server.status.error, 500) } : {}),
    }))
  },

  async 'mcp.connect'(ctx, params) {
    const directory = await sessionDirectory(ctx, params)
    await localRequest(
      'POST',
      `/api/experimental/mcp/${encodeURIComponent(requiredText(params, 'name', 128))}/connect`,
      { directory },
    )
    return {}
  },

  async 'mcp.disconnect'(ctx, params) {
    const directory = await sessionDirectory(ctx, params)
    await localRequest(
      'POST',
      `/api/experimental/mcp/${encodeURIComponent(requiredText(params, 'name', 128))}/disconnect`,
      { directory },
    )
    return {}
  },

  async 'sessions.command'(ctx, params) {
    const name = requiredText(params, 'name', 128)
    const text = typeof params.text === 'string' ? params.text.slice(0, 64 * 1024) : ''
    await ctx.session.command({ sessionID: sessionID(params), name, text })
    return {}
  },

  async 'sessions.btw'(ctx, params) {
    const answer = await ctx.session.generate({
      sessionID: sessionID(params),
      prompt: requiredText(params, 'text', 64 * 1024),
    })
    return { text: truncate(answer.text, MAX_TEXT), cost: answer.cost }
  },

  async 'sessions.compact'(ctx, params) {
    await ctx.session.compact({ sessionID: sessionID(params) })
    return {}
  },

  async 'sessions.rename'(ctx, params) {
    const id = sessionID(params)
    const title = optionalText(params, 'title', 256) ?? (await generateTitle(ctx, id))
    await ctx.session.update({ sessionID: id, title })
    return { title }
  },

  async 'sessions.agent'(ctx, params) {
    await ctx.session.switchAgent({
      sessionID: sessionID(params),
      agent: requiredText(params, 'agent', 128),
    })
    return {}
  },

  async 'sessions.model'(ctx, params) {
    const variant = optionalText(params, 'variant', 128)
    await ctx.session.switchModel({
      sessionID: sessionID(params),
      model: {
        providerID: requiredText(params, 'providerID', 128),
        id: requiredText(params, 'modelID', 256),
        ...(variant ? { variant } : {}),
      },
    })
    return {}
  },

  async 'sessions.move'(ctx, params) {
    await ctx.session.move({
      sessionID: sessionID(params),
      directory: requiredText(params, 'directory', 4096),
    })
    return {}
  },

  async 'sessions.abort'(ctx, params) {
    if (params.resume !== undefined && typeof params.resume !== 'boolean') throw new Error('Invalid resume')
    // resume: stop the current step, then go on with pending steering messages.
    await ctx.session.interrupt({ sessionID: sessionID(params), resume: params.resume === true })
    return {}
  },

  async 'sessions.export'(ctx, params) {
    const id = sessionID(params)
    const [session, messages] = await Promise.all([
      ctx.session.get({ sessionID: id }),
      ctx.session.context({ sessionID: id }),
    ])
    return { session, messages }
  },

  async 'permissions.list'(ctx, params) {
    return treePermissions(ctx, sessionID(params))
  },

  async 'permissions.reply'(ctx, params) {
    const decision = params.decision
    if (decision !== 'once' && decision !== 'always' && decision !== 'reject') {
      throw new Error('Invalid decision')
    }
    const requestID = requiredText(params, 'requestID', ID_LENGTH)
    const open = sessionID(params)
    // A subagent's request is filed under the subagent's session.
    const owner =
      (await treePermissions(ctx, open).catch(() => [])).find((r) => r.id === requestID)
        ?.sessionID ?? open
    await ctx.permission.reply({ sessionID: owner, requestID, decision })
    return {}
  },

  async 'forms.list'(ctx, params) {
    const forms = await ctx.session.form.list({ sessionID: sessionID(params) })
    return forms.map(projectForm)
  },

  async 'forms.reply'(ctx, params) {
    await ctx.session.form.reply({
      sessionID: sessionID(params),
      formID: requiredText(params, 'formID', ID_LENGTH),
      answer: formAnswer(params),
    })
    return {}
  },

  async 'forms.cancel'(ctx, params) {
    await ctx.session.form.cancel({
      sessionID: sessionID(params),
      formID: requiredText(params, 'formID', ID_LENGTH),
    })
    return {}
  },

  async 'catalog.get'(ctx) {
    const [agents, models, defaultModel, commands, skills, mcp] = await Promise.all([
      ctx.agent.list(),
      ctx.model.list(),
      ctx.model.default(),
      ctx.command.list(),
      ctx.skill.list(),
      ctx.mcp.list(),
    ])

    return {
      agents: agents.data
        .filter((agent) => agent.mode !== 'subagent' && !agent.hidden)
        .map((agent) => ({
          id: agent.id,
          name: agent.name,
          ...(agent.description ? { description: agent.description } : {}),
        })),
      models: models.data
        .filter((model) => model.enabled && (model.type === undefined || model.type === 'chat'))
        .slice(0, 2000)
        .map((model) => ({
          providerID: model.providerID,
          id: model.id,
          name: model.name,
          variants: model.variants.map((variant) => variant.id),
        })),
      defaultModel: defaultModel.data
        ? { providerID: defaultModel.data.providerID, id: defaultModel.data.id }
        : null,
      commands: commands.data.map((command) => ({
        name: command.name,
        ...(command.description ? { description: command.description } : {}),
      })),
      subagents: agents.data
        .filter((agent) => agent.mode !== 'primary' && !agent.hidden)
        .map((agent) => ({
          name: agent.name,
          ...(agent.description ? { description: agent.description } : {}),
        })),
      skills: skills.data.map((skill) => ({
        id: skill.id,
        name: skill.name,
        ...(skill.description ? { description: skill.description } : {}),
      })),
      mcp: mcp.data.map((server) => ({
        name: server.name,
        ...(server.title ? { title: server.title } : {}),
        status: server.status.status,
        ...('error' in server.status ? { error: server.status.error } : {}),
      })),
    }
  },

  async 'plugins.list'(ctx) {
    const plugins = await ctx.plugin.list()
    return plugins.data
      .filter((plugin) => plugin.source.type !== 'builtin' && plugin.id !== SELF_ID)
      .map((plugin) => ({
        id: plugin.id ?? 'unknown',
        source: plugin.source.type,
        ...('target' in plugin.source ? { target: plugin.source.target } : {}),
        ...('path' in plugin.source ? { target: plugin.source.path } : {}),
        ...('version' in plugin.source && plugin.source.version
          ? { version: plugin.source.version }
          : {}),
        features: plugin.features,
        status: plugin.state.status,
        ...(plugin.state.status === 'failed' ? { error: plugin.state.error } : {}),
      }))
  },

  /** Which plugins have updates: OpenCode's check, plus this plugin's release tag. */
  async 'plugins.check'() {
    const checked = await pluginCheck()
    return {
      version: PLUGIN_VERSION,
      outdated: outdatedTargets(checked.data, isPinnedOsbPlugin),
    }
  },

  /**
   * Updates what plugins.check found (`targets`), and moves this plugin to
   * `tag` when it is newer. OpenCode reloads both without a restart.
   */
  async 'plugins.update'(_ctx, params) {
    const targets = Array.isArray(params.targets) ? params.targets : []
    if (targets.length > 50 || targets.some((t) => typeof t !== 'string' || t.length > 512))
      throw new Error('Invalid targets')
    const tag = optionalText(params, 'tag', 32)
    if (tag !== undefined && !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('Invalid tag')
    // Only what OpenCode itself reports as outdated; never an arbitrary new source.
    const checked = await pluginCheck()
    const allowed = new Set(outdatedTargets(checked.data, isPinnedOsbPlugin))
    const update = (targets as string[]).filter((t) => allowed.has(t))
    if (update.length) await localRequest('POST', '/api/plugin/update', { body: { targets: update }, timeout: 170_000 })
    const self = tag ? await selfUpdate(tag) : []
    return { updated: update, self: self.map(({ from, to }) => ({ from, to })) }
  },

  async 'plugins.gui'(ctx, params) {
    const id = pluginID(params, 'id')
    const plugins = await ctx.plugin.list()
    const plugin = plugins.data.find((item) => item.id === id)
    if (!plugin || plugin.state.status !== 'active' || !plugin.features.gui) {
      throw new Error('No active GUI plugin with that id')
    }

    const manifest = await locateGuiManifest(plugin.source as PluginSource)
    if (!manifest) {
      throw new Error('GUI manifest not found')
    }
    return readGuiBundle(id, manifest)
  },

  async 'plugins.rpc'(ctx, params) {
    const rpcID = pluginID(params, 'rpcID')
    const method = requiredText(params, 'method', 128)
    const directory = optionalText(params, 'directory', 4096)
    if (directory) {
      // The plugin's own context is bound to this location; call the RPC in
      // the folder the viewer is looking at instead, like OpenCode Desktop.
      if (!isAbsolute(directory)) return { ok: false, error: 'Expected an absolute directory' }
      try {
        const reply = await localRequest<{ output?: unknown }>(
          'POST',
          `/api/rpc/${encodeURIComponent(rpcID)}/${encodeURIComponent(method)}`,
          { directory, body: { input: params.input ?? {} } },
        )
        return { ok: true, output: reply?.output ?? null }
      } catch (error) {
        return { ok: false, error: describeError(error) }
      }
    }
    const definition = {
      id: rpcID,
      methods: { [method]: { input: {}, output: {} } },
      events: {},
    }

    try {
      const client = ctx.rpc(definition) as unknown as Record<
        string,
        (input: unknown) => Promise<unknown>
      >
      const output = await client[method](params.input ?? {})
      return { ok: true, output: output ?? null }
    } catch (error) {
      return { ok: false, error: describeError(error) }
    }
  },

  async 'config.reload'(ctx) {
    await Promise.all([
      ctx.agent.reload(),
      ctx.command.reload(),
      ctx.skill.reload(),
      ctx.mcp.reload(),
      ctx.provider.reload(),
      ctx.model.reload(),
    ])
    return {}
  },
}

export const SUPPORTED_METHODS = Object.keys(handlers)

export async function callOpenCode(ctx: Context, method: string, params: Params): Promise<unknown> {
  const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined
  if (!handler) {
    throw new Error('Unsupported method')
  }
  return handler(ctx, params)
}
