import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { describePreview } from './browser-tabs.js'
import {
  folderOf,
  isHtmlPath,
  linkable,
  readWorkspaceFile,
  validWorkspacePath,
  workspacePath,
  workspaceURL,
} from './browser-workspace.js'

const SESSION = 'ses_ABC123'

test('workspace addresses round-trip and reject other sessions and escapes', () => {
  const url = workspaceURL(SESSION, 'report/a b.html')
  assert.equal(url.href, 'workspace://ses_abc123/report/a%20b.html')
  assert.equal(workspacePath(SESSION, url.href), 'report/a b.html')
  assert.equal(workspacePath('ses_other', url.href), undefined)
  for (const bad of [
    'workspace://ses_abc123/../x.html',
    'workspace://ses_abc123/a%2Fb.html',
    'workspace://ses_abc123/',
    'http://127.0.0.1/x.html',
  ])
    assert.equal(workspacePath(SESSION, bad), undefined, bad)
  assert(validWorkspacePath('a/b.html'))
  for (const bad of ['', '/a.html', 'a//b.html', 'a/../b.html', 'C:/a.html', 'a\\b.html'])
    assert(!validWorkspacePath(bad), bad)
})

test('HTML detection, folders and link scope follow the shown file', () => {
  assert(isHtmlPath('report/index.html'))
  assert(isHtmlPath('INDEX.HTM'))
  assert(!isHtmlPath('report/.html'))
  assert(!isHtmlPath('chart.png'))
  assert.equal(folderOf('report/index.html'), 'report')
  assert.equal(folderOf('index.html'), '')
  assert(linkable('report/details.html', 'report'))
  assert(linkable('report/sub/page.html', 'report'))
  assert(!linkable('notes.md', 'report'), 'parent folder')
  assert(!linkable('reportx/page.html', 'report'), 'sibling with the same prefix')
  assert(!linkable('report/.hidden/page.html', 'report'), 'hidden folder')
  assert(!linkable('report/.env', 'report'), 'hidden file')
  for (const secret of ['id_rsa', 'server.pem', 'tls.key', 'credentials.json', 'auth.json'])
    assert(!linkable(`report/${secret}`, 'report'), secret)
  assert(linkable('notes.md', ''), 'a root page reaches the workspace root')
})

test('a workspace page keeps only links its scope allows', () => {
  const url = workspaceURL(SESSION, 'report/index.html')
  const page = describePreview(
    url,
    200,
    'text/html',
    `<a href="details.html">Details</a><a href="../notes.md">Up</a><a href=".env">Env</a>
     <a href="http://127.0.0.1:3000/x">Web</a><a href="sub/deep.html#part">Deep</a>`,
    false,
    (target) => {
      const path = workspacePath(SESSION, target.href)
      return path !== undefined && linkable(path, 'report')
        ? workspaceURL(SESSION, path).href
        : undefined
    },
  )
  assert.deepEqual(page.links, [
    { url: 'workspace://ses_abc123/report/details.html', label: 'Details' },
    { url: 'workspace://ses_abc123/report/sub/deep.html', label: 'Deep' },
  ])
  // Without a custom rule, a workspace address has an opaque origin and keeps no links.
  assert.deepEqual(describePreview(url, 200, 'text/html', '<a href="details.html">D</a>').links, [])
})

test('reading a workspace file stays inside the workspace and the page folder', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'osb-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const outside = await mkdtemp(join(tmpdir(), 'osb-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await mkdir(join(root, 'report'))
  await writeFile(join(root, 'report', 'index.html'), '<title>Report</title><p>Body</p>')
  await writeFile(join(root, 'report', 'big.txt'), 'x'.repeat(20_000))
  await writeFile(join(root, 'report', 'bin.dat'), Buffer.from([1, 0, 2]))
  await writeFile(join(root, 'notes.md'), '# Notes')
  await writeFile(join(outside, 'secret.html'), 'SECRET')

  assert.deepEqual(await readWorkspaceFile(root, 'report/index.html'), {
    mime: 'text/html',
    text: '<title>Report</title><p>Body</p>',
    truncated: false,
  })
  const big = await readWorkspaceFile(root, 'report/big.txt', 'report')
  assert.equal(big.mime, 'text/plain')
  assert.equal(big.text.length, 8192)
  assert.equal(big.truncated, true)
  assert.deepEqual(await readWorkspaceFile(root, 'report/bin.dat', 'report'), {
    mime: '',
    text: 'Non-text file omitted.',
    truncated: false,
  })
  // A link from report/ cannot reach the parent folder, even though OpenCode could show it.
  await assert.rejects(readWorkspaceFile(root, 'notes.md', 'report'), /Invalid workspace path/)
  await assert.rejects(readWorkspaceFile(root, '../x.html'), /Invalid workspace path/)
  await assert.rejects(readWorkspaceFile(root, 'report'), /Not a file/)
  await assert.rejects(readWorkspaceFile(root, 'report/missing.html', 'report'))

  // A symlink inside the page folder that points out of the workspace is refused.
  let linked = true
  try {
    await symlink(join(outside, 'secret.html'), join(root, 'report', 'link.html'), 'file')
    await symlink(join(root, 'notes.md'), join(root, 'report', 'up.md'), 'file')
  } catch {
    linked = false // Creating symlinks needs Developer Mode or admin rights on Windows.
  }
  if (linked) {
    await assert.rejects(readWorkspaceFile(root, 'report/link.html', 'report'), /leaves/)
    await assert.rejects(readWorkspaceFile(root, 'report/link.html'), /leaves/)
    // Inside the workspace but outside the page folder.
    await assert.rejects(readWorkspaceFile(root, 'report/up.md', 'report'), /leaves the page/)
  }
})
