import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { previewPath, remotePath, workspacePrefix } from '@opencode/plugin-browser/preview-path'
import { clipPreviewText, MAX_PREVIEW_TEXT } from './browser-tabs.js'

const windows = process.platform === 'win32'
const MAX_FILE_READ = 16 * 1024
// Names a page's links never open, besides hidden (dot) names: keys, keystores and credential files.
const SECRET_NAME =
  /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.+\.(?:pem|key|p12|pfx|jks|keystore|env)|credentials(?:\.json)?|auth\.jsonc?|secrets?\.(?:json|ya?ml|toml))$/i

/** A portable workspace-relative path, as OpenCode sends it after checking the file. */
export const validWorkspacePath = (path: string) => previewPath(path, windows)

/** As OpenCode decides it: a file named only `.html` is not a page. */
export function isHtmlPath(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 && ['html', 'htm'].includes(name.slice(dot + 1).toLowerCase())
}

/** The address `tabs.list` shows for a workspace file on a remote server. */
export function workspaceURL(sessionID: string, path: string) {
  return new URL(workspacePrefix(sessionID) + path.split('/').map(encodeURIComponent).join('/'))
}

/** The workspace path an address names in this session, or undefined for any other address. */
export const workspacePath = (sessionID: string, address: string) =>
  remotePath(address, workspacePrefix(sessionID), windows)

export const folderOf = (path: string) =>
  path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''

/**
 * Whether a page shown from a workspace file may open `path` through a link: it must be in the
 * shown file's folder or below, with no hidden name and no secret filename beneath that folder.
 */
export function linkable(path: string, scope: string) {
  if (!validWorkspacePath(path)) return false
  if (scope && !path.startsWith(`${scope}/`)) return false
  const parts = (scope ? path.slice(scope.length + 1) : path).split('/')
  return parts.every((part) => !part.startsWith('.')) && !SECRET_NAME.test(parts.at(-1)!)
}

const inside = (base: string, target: string) => {
  const rel = relative(base, target)
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Reads the start of a workspace file for a preview. The physical file must stay inside the
 * workspace and, when `scope` is given, inside that folder, so a symlink reaches nothing else.
 * OpenCode authorized the file it was asked to show, so that one has no `scope`.
 */
export async function readWorkspaceFile(directory: string, path: string, scope?: string) {
  if (!validWorkspacePath(path) || (scope !== undefined && !linkable(path, scope)))
    throw new Error('Invalid workspace path')
  const root = await realpath(directory)
  const real = await realpath(resolve(root, ...path.split('/')))
  if (!inside(root, real)) throw new Error('Path leaves the workspace')
  if (scope) {
    const base = await realpath(resolve(root, ...scope.split('/')))
    if (!inside(root, base) || !inside(base, real)) throw new Error('Path leaves the page folder')
  }
  const info = await stat(real)
  if (!info.isFile()) throw new Error('Not a file')
  const handle = await open(real, 'r')
  try {
    const buffer = Buffer.alloc(Math.min(info.size, MAX_FILE_READ))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const bytes = buffer.subarray(0, bytesRead)
    if (bytes.subarray(0, 8192).includes(0))
      return { mime: '', text: 'Non-text file omitted.', truncated: false }
    const decoded = bytes.toString('utf8')
    const text = clipPreviewText(decoded, MAX_PREVIEW_TEXT)
    return {
      mime: isHtmlPath(path) ? 'text/html' : 'text/plain',
      text,
      truncated: info.size > bytesRead || text.length < decoded.length,
    }
  } finally {
    await handle.close()
  }
}
