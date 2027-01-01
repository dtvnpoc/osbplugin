/**
 * Plugin auto-update (`plugins.update` RPC, run by the manager on a schedule).
 *
 * - Branch specs such as `github:owner/repo#main` and npm ranges: OpenCode's own
 *   `plugin.check` marks them `outdated` and `plugin.update` installs and
 *   reloads them in place.
 * - This plugin on a branch (`#main`, what setup writes) updates like any
 *   other branch spec. Pinned to a release tag (`#v0.2.123`, older setups),
 *   OpenCode never reports it as outdated: its config entry is moved to the
 *   newest tag the manager offers. OpenCode watches the config and reloads.
 */
import { applyEdits, modify, parse } from 'jsonc-parser'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type UpdatePlan = {
  /** Package specs OpenCode reports as outdated. */
  outdated: string[]
  /** Config files whose osbplugin tag moves, as `from → to`. */
  self: { file: string; from: string; to: string }[]
}

type PluginInfo = {
  id?: string
  source: { type: string; target?: string; version?: string; outdated?: true }
  state: { status: string }
}

const TAG = /^v\d+\.\d+\.\d+$/
const OSB = /^(github:[\w.-]+\/osbplugin|git\+https:\/\/github\.com\/[\w.-]+\/osbplugin(?:\.git)?)#(v\d+\.\d+\.\d+)$/

/** Plugins OpenCode can update itself: package sources it marks outdated. */
export function outdatedTargets(list: PluginInfo[], skip: (target: string) => boolean): string[] {
  return [
    ...new Set(
      list
        .filter((p) => p.source.type === 'package' && p.source.outdated && p.source.target)
        .map((p) => p.source.target!)
        .filter((target) => !skip(target)),
    ),
  ]
}

export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

/** The osbplugin spec with its tag moved to `tag`, or null when it is not a pinned osbplugin release. */
export function retag(spec: string, tag: string): string | null {
  const match = OSB.exec(spec)
  if (!match || !TAG.test(tag) || compareVersions(tag, match[2]) <= 0) return null
  return `${match[1]}#${tag}`
}

function packageOf(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry
  if (Array.isArray(entry) && typeof entry[0] === 'string') return entry[0]
  if (entry && typeof entry === 'object' && typeof (entry as { package?: unknown }).package === 'string')
    return (entry as { package: string }).package
  return undefined
}

/** Edits one config text so every pinned osbplugin entry uses `tag`. Comments and layout stay. */
export function retagConfig(text: string, tag: string): { text: string; from: string; to: string } | null {
  const config = parse(text, [], { allowTrailingComma: true }) as { plugins?: unknown[] } | undefined
  const plugins = Array.isArray(config?.plugins) ? config.plugins : []
  let next = text
  let change: { from: string; to: string } | null = null
  plugins.forEach((entry, index) => {
    const spec = packageOf(entry)
    const moved = spec ? retag(spec, tag) : null
    if (!spec || !moved) return
    const path: (string | number)[] =
      typeof entry === 'string' ? ['plugins', index] : Array.isArray(entry) ? ['plugins', index, 0] : ['plugins', index, 'package']
    next = applyEdits(next, modify(next, path, moved, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } }))
    change = { from: spec, to: moved }
  })
  return change ? { text: next, ...(change as { from: string; to: string }) } : null
}

/** The global OpenCode config files that may list this plugin. */
export function configFiles(): string[] {
  const root = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'opencode')
  return ['opencode.jsonc', 'opencode.json'].map((name) => join(root, name)).filter((file) => existsSync(file))
}

/** Moves osbplugin to `tag` in the given config files (atomic writes). */
export async function selfUpdate(tag: string, files = configFiles()): Promise<UpdatePlan['self']> {
  const changed: UpdatePlan['self'] = []
  for (const file of files) {
    const text = await readFile(file, 'utf8').catch(() => null)
    if (text === null) continue
    const edit = retagConfig(text, tag)
    if (!edit) continue
    const temp = `${file}.osb-update-${process.pid}`
    await writeFile(temp, edit.text, { mode: 0o600 })
    await rename(temp, file)
    changed.push({ file, from: edit.from, to: edit.to })
  }
  return changed
}

export const isOsbPlugin = (target: string) => /(?:^|[\\/:])osbplugin(?:[@#\\/.]|$)/i.test(target)

/** This plugin pinned to a release tag: moved by `selfUpdate`, never by OpenCode's update. */
export const isPinnedOsbPlugin = (target: string) => OSB.test(target)
