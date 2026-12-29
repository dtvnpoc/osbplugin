/**
 * Key-based merge of the synced (cloud) opencode config into the local one.
 *
 * - Start from the local file; the cloud's keys go on top (cloud wins on a
 *   conflict), objects merged key by key, arrays replaced except `plugins`.
 * - Keys only the computer has are kept: a local MCP server, a local model
 *   override that the cloud doesn't set, an extra plugin.
 * - Removal: a key or plugin the previous cloud copy had and the new one
 *   doesn't is removed locally, unless it was changed locally since.
 * - `plugins`: one entry per package. Entries with options win over the bare
 *   name (`"github:x/y#main"` vs `{ package, options }`); local and cloud
 *   entries for the same package are merged the same way, cloud first.
 * - `mcp.servers.*` that run a local command are machine specific: a cloud
 *   server never replaces a local one with the same name.
 */

import { applyEdits, modify, parse } from 'jsonc-parser'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type Obj = { [key: string]: Json }

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))

function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted)
  if (isObj(v))
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sorted(v[k])]),
    )
  return v
}

/** The package a plugin entry names (`"pkg"`, `["pkg", opts]`, `{ package, options }`). */
export function pluginPackage(entry: unknown): string | null {
  if (typeof entry === 'string') return entry
  if (Array.isArray(entry) && typeof entry[0] === 'string') return entry[0]
  if (isObj(entry) && typeof entry.package === 'string') return entry.package
  return null
}

/** Package without a version or ref: `github:a/b#main` and `github:a/b#v1` are one plugin. */
export function pluginName(pkg: string): string {
  const hash = pkg.indexOf('#')
  let name = hash >= 0 ? pkg.slice(0, hash) : pkg
  // npm `name@range`, keeping a leading scope `@scope/name`.
  const at = name.lastIndexOf('@')
  if (at > 0) name = name.slice(0, at)
  return name.toLowerCase()
}

function hasOptions(entry: unknown): boolean {
  if (Array.isArray(entry)) return entry.length > 1 && isObj(entry[1]) && Object.keys(entry[1]).length > 0
  if (isObj(entry)) return isObj(entry.options) && Object.keys(entry.options).length > 0
  return false
}

/**
 * One entry per plugin. Order: first appearance. For duplicates, an entry
 * with options beats a bare one; between two of the same kind the earlier wins
 * (callers pass the cloud's list first).
 */
export function dedupePlugins(entries: Json[]): Json[] {
  const out: Json[] = []
  const index = new Map<string, number>()
  for (const entry of entries) {
    const pkg = pluginPackage(entry)
    if (!pkg) {
      out.push(entry)
      continue
    }
    const name = pluginName(pkg)
    const at = index.get(name)
    if (at === undefined) {
      index.set(name, out.length)
      out.push(entry)
    } else if (hasOptions(entry) && !hasOptions(out[at])) {
      out[at] = entry
    }
  }
  return out
}

/** A server started from a local command (machine specific). */
const localServer = (v: unknown) => isObj(v) && (v.type === 'local' || Array.isArray(v.command))

function mergeValue(local: Json | undefined, cloud: Json, previous: Json | undefined, path: string[]): Json {
  if (isObj(cloud) && isObj(local)) return mergeObject(local, cloud, isObj(previous) ? previous : undefined, path)
  return cloud
}

function mergeObject(local: Obj, cloud: Obj, previous: Obj | undefined, path: string[]): Obj {
  const out: Obj = {}
  // Local order first, then new cloud keys.
  const keys = [...Object.keys(local), ...Object.keys(cloud).filter((k) => !(k in local))]
  const servers = path.join('.') === 'mcp.servers'
  for (const key of keys) {
    const here = local[key]
    const there = cloud[key]
    const before = previous?.[key]
    if (key in cloud) {
      if (path.length === 0 && key === 'plugins') {
        out[key] = mergePlugins(here, there, before)
      } else if (servers && key in local && localServer(here) && !same(here, there)) {
        // A machine-specific local server keeps its own definition.
        out[key] = here as Json
      } else {
        out[key] = mergeValue(here, there, before, [...path, key])
      }
    } else if (previous && key in previous && same(here, before)) {
      // The cloud removed it and it wasn't changed here: remove it too.
      continue
    } else {
      out[key] = here as Json
    }
  }
  return out
}

function mergePlugins(local: Json | undefined, cloud: Json, previous: Json | undefined): Json {
  const cloudList = Array.isArray(cloud) ? cloud : []
  const localList = Array.isArray(local) ? local : []
  const previousNames = new Set(
    (Array.isArray(previous) ? previous : []).map(pluginPackage).filter(Boolean).map((p) => pluginName(p!)),
  )
  const cloudNames = new Set(cloudList.map(pluginPackage).filter(Boolean).map((p) => pluginName(p!)))
  // Local entries the cloud dropped since last time go; local-only ones stay.
  const kept = localList.filter((entry) => {
    const pkg = pluginPackage(entry)
    if (!pkg) return true
    const name = pluginName(pkg)
    return cloudNames.has(name) || !previousNames.has(name)
  })
  return dedupePlugins([...cloudList, ...kept])
}

/**
 * Local config + cloud config → merged config. `previous` is the cloud copy
 * last applied (for removals); without it nothing local is removed.
 */
export function mergeConfig(local: Obj, cloud: Obj, previous?: Obj): Obj {
  return mergeObject(local, cloud, previous, [])
}

/**
 * Writes `merged` over the JSONC text `old` key by key, so comments and
 * formatting of keys that did not change are kept.
 */
export function rewriteConfig(old: string, merged: Obj): string {
  let current: unknown
  try {
    current = parse(old, [], { allowTrailingComma: true })
  } catch {
    current = undefined
  }
  if (!isObj(current)) return `${JSON.stringify(merged, null, 2)}\n`
  let text = old
  for (const key of Object.keys(current)) {
    if (!(key in merged)) text = applyEdits(text, modify(text, [key], undefined, FORMAT))
  }
  for (const [key, value] of Object.entries(merged)) {
    if (!same(current[key], value)) text = applyEdits(text, modify(text, [key], value, FORMAT))
  }
  return text
}

const FORMAT = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } }
