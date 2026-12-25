// Per-computer MCP rules and synced MCP servers from the manager.
//
// The manager sends, for this computer, the state of every MCP server it has
// a rule for: `on`, `off` (listed but not started until someone turns it on)
// or `hidden` (not listed at all). Servers without a rule keep whatever the
// config files say.
//
// Servers from the synced `opencode.json` are also added here at runtime
// instead of being written to the local config file. Rules and servers are
// applied with one MCP transform, so rules also cover synced servers. Both
// are saved next to the sync record, because OpenCode builds the MCP list
// before the manager connects: a hidden server must not start, even briefly,
// after a restart.

import type { Plugin } from '@opencode/plugin'
import { randomUUID } from 'node:crypto'
import { readFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { enrollmentDirectory } from './enrollment.js'

export type McpState = 'on' | 'off' | 'hidden'
export type McpRules = Record<string, McpState>
/** Synced servers as written in the shared config, before variable substitution. */
export type RuntimeMcp = { servers: Record<string, unknown>; timeout?: Record<string, unknown> }

const STATES: readonly string[] = ['on', 'off', 'hidden']
export const MAX_RUNTIME_SERVERS = 200

export function parseRules(value: unknown): McpRules | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value)
  if (entries.length > 200) return null
  const rules: McpRules = Object.create(null)
  for (const [name, state] of entries) {
    if (!name || name.length > 128 || typeof state !== 'string' || !STATES.includes(state))
      return null
    rules[name] = state as McpState
  }
  return rules
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** Only well-formed local or remote servers are moved out of the config file. */
export function validServer(name: string, value: unknown): boolean {
  if (!name || name.length > 128 || !isObject(value)) return false
  if (value.type === 'local')
    return (
      Array.isArray(value.command) &&
      value.command.length > 0 &&
      value.command.every((part) => typeof part === 'string')
    )
  return value.type === 'remote' && typeof value.url === 'string'
}

export function parseRuntimeMcp(value: unknown): RuntimeMcp | null {
  if (!isObject(value) || !isObject(value.servers)) return null
  const entries = Object.entries(value.servers)
  if (
    entries.length > MAX_RUNTIME_SERVERS ||
    !entries.every(([name, cfg]) => validServer(name, cfg))
  )
    return null
  if (value.timeout !== undefined && !isObject(value.timeout)) return null
  const servers: Record<string, unknown> = Object.create(null)
  for (const [name, cfg] of entries) servers[name] = cfg
  return value.timeout ? { servers, timeout: value.timeout } : { servers }
}

// The same substitutions OpenCode applies to config documents. Transforms
// receive parsed values, so they must be resolved here.
async function substitute(value: unknown, root: string): Promise<unknown> {
  if (typeof value === 'string') {
    let text = value.replace(/\{env:([^}]+)\}/g, (_, name: string) => process.env[name] ?? '')
    for (const match of text.matchAll(/\{file:([^}]+)\}/g)) {
      const path = match[1].startsWith('~/')
        ? join(homedir(), match[1].slice(2))
        : resolve(root, match[1])
      const content = await readFile(path, 'utf8').then(
        (data) => data.trim(),
        () => '',
      )
      text = text.replace(match[0], () => content)
    }
    return text
  }
  if (Array.isArray(value)) return Promise.all(value.map((item) => substitute(item, root)))
  if (isObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = await substitute(item, root)
    return out
  }
  return value
}

async function resolveServers(state: RuntimeMcp, root: string) {
  const resolved: [string, Record<string, unknown>][] = []
  for (const [name, cfg] of Object.entries(state.servers)) {
    const server = (await substitute(cfg, root)) as Record<string, unknown>
    // A global mcp.timeout applies to servers from config files; keep that.
    if (state.timeout)
      server.timeout = {
        ...((await substitute(state.timeout, root)) as object),
        ...(isObject(server.timeout) ? server.timeout : {}),
      }
    resolved.push([name, server])
  }
  return resolved
}

type Editor = {
  get(name: string): { disabled?: boolean } | undefined
  set?(name: string, config: never): void
  update(name: string, update: (config: { disabled?: boolean }) => void): void
  remove(name: string): void
}

/** What the transform does to one server's config. */
export function applyRule(editor: Editor, rules: McpRules): void {
  for (const [name, state] of Object.entries(rules)) {
    if (!editor.get(name)) continue
    if (state === 'hidden') editor.remove(name)
    else
      editor.update(name, (config) => {
        config.disabled = state === 'off'
      })
  }
}

const sameRules = (a: McpRules, b: McpRules) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort())

async function saveJSON(file: string, value: unknown) {
  await mkdir(enrollmentDirectory(), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 })
  await rename(temporary, file)
}

/**
 * Keeps the current rules and synced servers for one config directory.
 * Every osbplugin instance (one per project folder) registers the transform;
 * they all read the same saved state.
 */
export class McpAccess {
  private rules: McpRules = Object.create(null)
  private runtime: RuntimeMcp = { servers: Object.create(null) }
  private resolved: [string, Record<string, unknown>][] = []
  private readonly file: string
  private readonly serversFile: string

  constructor(
    key: string,
    private readonly root = '.',
  ) {
    this.file = join(enrollmentDirectory(), `mcp-${key}.json`)
    this.serversFile = join(enrollmentDirectory(), `mcp-servers-${key}.json`)
  }

  async load(): Promise<void> {
    try {
      this.rules = parseRules(JSON.parse(await readFile(this.file, 'utf8'))) ?? this.rules
    } catch {
      // No rules yet, or an unreadable file: the config files decide.
    }
    await this.refresh()
  }

  register(ctx: Plugin.Context) {
    return ctx.mcp.transform((editor) => {
      // A project config defining the same server keeps precedence, as it did over the file.
      for (const [name, server] of this.resolved) {
        if (editor.get(name)) continue
        try {
          editor.set(name, server as never)
        } catch {
          // One rejected server must not stop the others or the access rules.
        }
      }
      applyRule(editor, this.rules)
    })
  }

  /** Synced servers as configured, without resolved secrets. */
  servers(): Record<string, unknown> {
    return this.runtime.servers
  }

  /**
   * Stores new rules and reloads MCP when they changed. Reloading restarts
   * servers, so it is skipped when the rules are the same.
   */
  async update(ctx: Plugin.Context, value: unknown): Promise<void> {
    if (await this.save(value)) await ctx.mcp.reload()
  }

  /** Stores new rules. Returns whether they changed, so MCP must be reloaded. */
  async save(value: unknown): Promise<boolean> {
    const rules = parseRules(value ?? {})
    if (!rules) throw new Error('invalid_mcp_rules')
    if (sameRules(rules, this.rules)) return false
    this.rules = rules
    await saveJSON(this.file, rules)
    return true
  }

  /** Saves synced servers. Returns whether MCP must be reloaded. */
  async setServers(value: RuntimeMcp): Promise<boolean> {
    const runtime = parseRuntimeMcp(value)
    if (!runtime) throw new Error('invalid_mcp_servers')
    if (JSON.stringify(runtime) === JSON.stringify(this.runtime)) return false
    await saveJSON(this.serversFile, runtime)
    return this.use(runtime)
  }

  /** Picks up rules and servers saved by the process connected to the manager. */
  async poll(): Promise<boolean> {
    let changed = false
    try {
      const rules = parseRules(JSON.parse(await readFile(this.file, 'utf8')))
      if (rules && !sameRules(rules, this.rules)) {
        this.rules = rules
        changed = true
      }
    } catch {
      // No rules saved yet.
    }
    return (await this.refresh()) || changed
  }

  /** Picks up servers saved by another instance. Returns whether they changed. */
  async refresh(): Promise<boolean> {
    let runtime: RuntimeMcp | null = null
    try {
      runtime = parseRuntimeMcp(JSON.parse(await readFile(this.serversFile, 'utf8')))
    } catch {
      return false
    }
    if (!runtime || JSON.stringify(runtime) === JSON.stringify(this.runtime)) return false
    return this.use(runtime)
  }

  private async use(runtime: RuntimeMcp) {
    this.resolved = await resolveServers(runtime, this.root)
    this.runtime = runtime
    return true
  }
}
