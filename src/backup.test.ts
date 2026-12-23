import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { backupPath, writeManagedFile } from './settings.js'

test('overwrites keep one backup outside the config folder and drop old copies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osb-backup-'))
  const previous = process.env.OSB_ENROLLMENT_DIR
  try {
    process.env.OSB_ENROLLMENT_DIR = join(root, 'enroll')
    const config = join(root, 'config')
    await writeManagedFile(config, 'AGENTS.md', 'one')
    await writeFile(join(config, 'AGENTS.md.osb-backup-1-abc-def'), 'old')
    await writeFile(join(config, 'AGENTS.md.osbplugin-backup-2'), 'old')
    await writeFile(join(config, 'notes.osb-backup-x.txt'), 'user file')
    await writeManagedFile(config, 'AGENTS.md', 'two')
    await writeManagedFile(config, 'AGENTS.md', 'two')
    await writeManagedFile(config, 'AGENTS.md', 'three')
    assert.deepEqual((await readdir(config)).sort(), ['AGENTS.md', 'notes.osb-backup-x.txt'])
    assert.equal(await readFile(join(config, 'AGENTS.md'), 'utf8'), 'three')
    const saved = backupPath(join(config, 'AGENTS.md'))
    assert.equal(await readFile(saved, 'utf8'), 'two')
    assert.equal((await readdir(join(root, 'enroll', 'backups'))).length, 1)
  } finally {
    if (previous === undefined) delete process.env.OSB_ENROLLMENT_DIR
    else process.env.OSB_ENROLLMENT_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})
