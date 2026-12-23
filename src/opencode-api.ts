import type { Plugin } from '@opencode/plugin'
import { mkdir, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { ownServer } from './sync-auth.js'
import { locateGuiManifest, readGuiBundle, type PluginSource } from './plugin-gui.js'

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
}

export type RemotePermission = {
  id: string
  action: string
  resources: string[]
}

export type RemoteFormField = {
  key: string
  type: 'string' | 'number' | 'integer' | 'boolean' | 'multiselect' | 'external'
  title?: string
  description?: string
  required?: boolean
  placeholder?: string
  options?: { value: string; label: string; description?: string }[]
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

const TITLE_KEYS = ['description', 'command', 'filePath', 'path', 'pattern', 'url', 'query']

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
  return truncate(JSON.stringify(record), 120)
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
  if (state.status === 'error') {
    tool.error = state.error.message
  }
  return tool
}

function projectMessage(message: SessionMessage): RemoteMessage | null {
  const base = { id: message.id, time: message.time.created }

  switch (message.type) {
    case 'user': {
      const files = (message.files ?? []).map((file) => `[file: ${file.name ?? file.mime}]`)
      return {
        ...base,
        role: 'user',
        text: truncate([message.text, ...files].filter(Boolean).join('\n'), MAX_TEXT),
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
async function localGet<T>(path: string, directory?: string): Promise<T> {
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

const handlers: Record<string, Handler> = {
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

  async 'sessions.list'(ctx) {
    return (await sessionPage(ctx, {})).sessions
  },

  async 'sessions.search'(ctx, params) {
    return sessionPage(ctx, params)
  },

  async 'sessions.get'(ctx, params) {
    const session = await ctx.session.get({ sessionID: sessionID(params) })
    return describeSession(session)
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

  async 'sessions.prompt'(ctx, params) {
    const delivery = params.delivery
    if (delivery !== undefined && delivery !== 'steer' && delivery !== 'queue') {
      throw new Error('Invalid delivery')
    }
    const admission = await ctx.session.prompt({
      sessionID: sessionID(params),
      text: requiredText(params, 'text', 64 * 1024),
      ...(delivery ? { delivery } : {}),
    })
    return { id: admission.id }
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
    await ctx.session.interrupt({ sessionID: sessionID(params) })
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
    const requests = await ctx.permission.list({ sessionID: sessionID(params) })
    return requests.map((request): RemotePermission => ({
      id: request.id,
      action: request.action,
      resources: request.resources,
    }))
  },

  async 'permissions.reply'(ctx, params) {
    const decision = params.decision
    if (decision !== 'once' && decision !== 'always' && decision !== 'reject') {
      throw new Error('Invalid decision')
    }
    await ctx.permission.reply({
      sessionID: sessionID(params),
      requestID: requiredText(params, 'requestID', ID_LENGTH),
      decision,
    })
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
