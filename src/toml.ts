// Minimal TOML reader for OpenCode `plugin.toml` manifests. Supports what
// manifests use: top-level `key = value` pairs with strings, numbers,
// booleans and single-line arrays of those. Tables are skipped.

export type TomlValue = string | number | boolean | TomlValue[]

function parseString(source: string, start: number): [string, number] {
  const quote = source[start]
  let index = start + 1
  let result = ''

  while (index < source.length) {
    const char = source[index]
    if (char === quote) {
      return [result, index + 1]
    }
    if (quote === '"' && char === '\\') {
      const next = source[index + 1]
      const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' }
      if (next === 'u' || next === 'U') {
        const length = next === 'u' ? 4 : 8
        const code = Number.parseInt(source.slice(index + 2, index + 2 + length), 16)
        result += String.fromCodePoint(code)
        index += 2 + length
        continue
      }
      result += escapes[next] ?? next
      index += 2
      continue
    }
    result += char
    index += 1
  }
  throw new Error('Unterminated string')
}

function skipSpace(source: string, index: number): number {
  while (index < source.length && /[ \t]/.test(source[index])) {
    index += 1
  }
  return index
}

function parseValue(source: string, start: number): [TomlValue, number] {
  const index = skipSpace(source, start)
  const char = source[index]

  if (char === '"' || char === "'") {
    return parseString(source, index)
  }

  if (char === '[') {
    const items: TomlValue[] = []
    let cursor = index + 1
    while (cursor < source.length) {
      cursor = skipSpace(source, cursor)
      if (source[cursor] === ']') {
        return [items, cursor + 1]
      }
      const [item, next] = parseValue(source, cursor)
      items.push(item)
      cursor = skipSpace(source, next)
      if (source[cursor] === ',') {
        cursor += 1
      }
    }
    throw new Error('Unterminated array')
  }

  const match = /^[^,\]\s#]+/.exec(source.slice(index))
  if (!match) {
    throw new Error('Invalid value')
  }
  const word = match[0]
  const end = index + word.length
  if (word === 'true' || word === 'false') {
    return [word === 'true', end]
  }
  const number = Number(word.replace(/_/g, ''))
  if (Number.isFinite(number)) {
    return [number, end]
  }
  throw new Error(`Invalid value: ${word}`)
}

export function parse(source: string): Record<string, TomlValue> {
  const result: Record<string, TomlValue> = {}
  let inTable = false

  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    if (line.startsWith('[')) {
      inTable = true
      continue
    }
    if (inTable) {
      continue
    }

    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line)
    if (!match) {
      throw new Error(`Invalid line: ${line.slice(0, 40)}`)
    }
    const [value] = parseValue(match[2], 0)
    result[match[1]] = value
  }

  return result
}
