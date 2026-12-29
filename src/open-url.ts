import { spawn } from 'node:child_process'

/** Only web links are opened or copied (never a file or a command). */
export function webUrl(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null
  } catch {
    return null
  }
}

/** The command that opens a URL in the default browser on this platform. */
export function opener(platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === 'darwin') return ['open', []]
  if (platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler']]
  return ['xdg-open', []]
}

/** Opens a link in the default browser. Resolves false when no opener could run (SSH, headless). */
export function openInBrowser(value: string): Promise<boolean> {
  const url = webUrl(value)
  if (!url) return Promise.resolve(false)
  const [command, args] = opener()
  return new Promise((resolve) => {
    try {
      const child = spawn(command, [...args, url], { detached: true, stdio: 'ignore' })
      child.once('error', () => resolve(false))
      child.once('spawn', () => {
        child.unref()
        resolve(true)
      })
    } catch {
      resolve(false)
    }
  })
}

/** OSC 52: the terminal copies the text to the clipboard, also through SSH. */
export function osc52(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`
}

export function copyToClipboard(value: string): boolean {
  const url = webUrl(value)
  if (!url || !process.stdout.isTTY) return false
  process.stdout.write(osc52(url))
  return true
}
