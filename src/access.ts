// Per-computer MCP rules from the manager.
//
// The manager sends, for this computer, the state of every MCP server it has
// a rule for: `on`, `off` (listed but not started until someone turns it on)
// or `hidden` (not listed at all). Servers without a rule keep whatever the
// config files say.
//
// The rules are applied with an MCP transform, so the config files on disk
// never change and nothing has to be merged back. They are also saved next
// to the sync record, because OpenCode builds the MCP list before the
// manager connects: a hidden server must not start, even briefly, after a
// restart.

import type { Plugin } from '@opencode/plugin'
import { randomUUID } from 'node:crypto'
import { readFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { enrollmentDirectory } from './enrollment.js'

export type McpState = 'on' | 'off' | 'hidden'
export type McpRules = Record<string, McpState>

const STATES: readonly string[] = ['on', 'off', 'hidden']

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

/** What the transform does to one server's config. */
export function applyRule(
  editor: {
    get(name: string): { disabled?: boolean } | undefined
    update(name: string, update: (config: { disabled?: boolean }) => void): void
    remove(name: string): void
  },
  rules: McpRules,
): void {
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

/**
 * Keeps the current rules for one config directory. Every osbplugin
 * instance (one per project folder) registers the transform; they all read
 * the same saved rules.
 */
export class McpAccess {
  private rules: McpRules = Object.create(null)
  private readonly file: string

  constructor(key: string) {
    this.file = join(enrollmentDirectory(), `mcp-${key}.json`)
  }

  async load(): Promise<void> {
    try {
      this.rules = parseRules(JSON.parse(await readFile(this.file, 'utf8'))) ?? this.rules
    } catch {
      // No rules yet, or an unreadable file: the config files decide.
    }
  }

  register(ctx: Plugin.Context) {
    return ctx.mcp.transform((editor) => applyRule(editor, this.rules))
  }

  /**
   * Stores new rules and reloads MCP when they changed. Reloading restarts
   * servers, so it is skipped when the rules are the same.
   */
  async update(ctx: Plugin.Context, value: unknown): Promise<void> {
    const rules = parseRules(value ?? {})
    if (!rules) throw new Error('invalid_mcp_rules')
    if (sameRules(rules, this.rules)) return
    this.rules = rules
    await mkdir(enrollmentDirectory(), { recursive: true, mode: 0o700 })
    const temporary = `${this.file}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(rules), { mode: 0o600 })
    await rename(temporary, this.file)
    await ctx.mcp.reload()
  }
}
