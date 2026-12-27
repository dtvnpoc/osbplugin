import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { ConnectionLock, LOCK_STALE_MS } from './connection-lock.js'
import {
  computerKey,
  computerLocation,
  forgetComputerEnrollment,
  legacyEnrollments,
  loadComputerEnrollment,
  markMigrated,
  migrated,
  pickLegacy,
  removeLegacy,
  saveComputerEnrollment,
  takeSetupCode,
} from './enrollment.js'

const HOST = 'https://osb.example.com'
const token = (c: string) => c.repeat(64)

async function withDirs(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'osb-enroll-'))
  const saved = {
    e: process.env.OSB_ENROLLMENT_DIR,
    d: process.env.XDG_DATA_HOME,
    w: process.env.OSB_WORKSPACE,
  }
  process.env.OSB_ENROLLMENT_DIR = join(dir, 'enroll')
  process.env.XDG_DATA_HOME = join(dir, 'data')
  delete process.env.OSB_WORKSPACE
  try {
    await run(dir)
  } finally {
    for (const [key, value] of [
      ['OSB_ENROLLMENT_DIR', saved.e],
      ['XDG_DATA_HOME', saved.d],
      ['OSB_WORKSPACE', saved.w],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
}

/** Writes a per-location enrollment the way plugin 0.2.110 did. */
async function legacy(location: string, clientId: string, t: string, age = 0) {
  const key = createHash('sha256')
    .update(`${HOST}\n${resolve(location)}`)
    .digest('hex')
  const file = join(process.env.OSB_ENROLLMENT_DIR!, `${key}.json`)
  await writeFile(
    file,
    JSON.stringify({ host: HOST, location: resolve(location), clientId, token: t }),
  )
  const when = new Date(Date.now() - age)
  await utimes(file, when, when)
}

test('one enrollment per computer, keyed by manager and OpenCode data folder', async () => {
  await withDirs(async (dir) => {
    const first = computerKey(HOST)
    assert.equal(computerKey(HOST + '/'), first)
    process.env.XDG_DATA_HOME = join(dir, 'other-data')
    assert.notEqual(computerKey(HOST), first, 'another data folder is another computer')
    process.env.XDG_DATA_HOME = join(dir, 'data')

    assert.equal(await loadComputerEnrollment(HOST), null)
    const enrollment = {
      host: HOST,
      location: computerLocation(),
      clientId: 'c1',
      token: token('a'),
    }
    await saveComputerEnrollment(enrollment)
    assert.deepEqual(await loadComputerEnrollment(HOST), enrollment)
    assert.equal(await loadComputerEnrollment('https://other.example.com'), null)

    // A revoked token is forgotten, but not a newer one saved by another process.
    await forgetComputerEnrollment(HOST, token('b'))
    assert.deepEqual(await loadComputerEnrollment(HOST), enrollment)
    await forgetComputerEnrollment(HOST, token('a'))
    assert.equal(await loadComputerEnrollment(HOST), null)
  })
})

test('the computer location is the workspace or the home folder', async () => {
  await withDirs(async (dir) => {
    assert.equal(computerLocation(), resolve(homedir()))
    process.env.OSB_WORKSPACE = join(dir, 'ws')
    assert.equal(computerLocation(), resolve(dir, 'ws'))
  })
})

test('migration keeps the home folder enrollment, else the newest, and retires the rest', async () => {
  await withDirs(async (dir) => {
    await saveComputerEnrollment({ host: HOST, location: '/x', clientId: 'tmp', token: token('f') })
    await forgetComputerEnrollment(HOST, token('f'))
    await legacy(join(dir, 'project'), 'project-client', token('1'), 1_000)
    await legacy(join(dir, 'older'), 'older-client', token('2'), 60_000)
    // Ignored: another manager, and a file not at its own name.
    const otherKey = createHash('sha256')
      .update(`https://other.example.com\n${resolve(dir)}`)
      .digest('hex')
    await writeFile(
      join(process.env.OSB_ENROLLMENT_DIR!, `${otherKey}.json`),
      JSON.stringify({
        host: 'https://other.example.com',
        location: resolve(dir),
        clientId: 'x',
        token: token('3'),
      }),
    )
    await writeFile(
      join(process.env.OSB_ENROLLMENT_DIR!, `${'0'.repeat(64)}.json`),
      JSON.stringify({ host: HOST, location: resolve(dir), clientId: 'moved', token: token('4') }),
    )

    let found = await legacyEnrollments(HOST)
    assert.deepEqual(found.map((e) => e.clientId).sort(), ['older-client', 'project-client'])
    assert.equal(
      pickLegacy(found)?.clientId,
      'project-client',
      'newest without a home folder entry',
    )

    await legacy(homedir(), 'home-client', token('5'), 120_000)
    found = await legacyEnrollments(HOST)
    assert.equal(pickLegacy(found)?.clientId, 'home-client', 'the home folder wins over newer ones')

    await removeLegacy(found)
    const left = await readdir(process.env.OSB_ENROLLMENT_DIR!)
    assert.equal(left.filter((n) => /^[a-f0-9]{64}\.json$/.test(n)).length, 2)
    assert.equal(pickLegacy([]), null)

    assert.equal(await migrated(HOST), false)
    await markMigrated(HOST)
    assert.equal(await migrated(HOST), true)
  })
})

test('one process holds the connection lock until it stops or goes quiet', async () => {
  await withDirs(async (dir) => {
    const file = join(dir, 'enroll', 'connection-test.lock')
    let now = Date.now()
    const a = new ConnectionLock(file, () => now)
    const b = new ConnectionLock(file, () => now)

    assert.equal(await a.acquire(), true)
    assert.equal(await b.acquire(), false, 'held by a')
    assert.equal(await a.acquire(), true, 'the holder keeps it')

    // A holder that stops refreshing is replaced, and notices on its next refresh.
    now += LOCK_STALE_MS + 1_000
    assert.equal(await b.acquire(), true)
    assert.equal(await a.refresh(), false)
    assert.equal(a.owned, false)
    assert.equal(await a.acquire(), false)

    // Releasing hands it over at once.
    await b.release()
    assert.equal(await a.acquire(), true)

    // A dead holder is replaced without waiting.
    await a.release()
    await writeFile(file, JSON.stringify({ owner: 'gone', pid: 2 ** 30, at: now }))
    assert.equal(await b.acquire(), true)

    // An unreadable lock is respected until its file is stale (real clock: it uses the file time).
    await b.release()
    await writeFile(file, '{')
    const c = new ConnectionLock(file)
    assert.equal(await c.acquire(), false)
    const old = new Date(Date.now() - LOCK_STALE_MS - 5_000)
    await utimes(file, old, old)
    assert.equal(await c.acquire(), true)
  })
})

test('a lock left by a stopped copy in this process is free at once (location reload)', async () => {
  await withDirs(async (dir) => {
    const file = join(dir, 'enroll', 'connection-reload.lock')
    const now = Date.now()
    await mkdir(join(dir, 'enroll'), { recursive: true })
    // Stamped by this process, by an owner that never released (stopped copy).
    await writeFile(file, JSON.stringify({ owner: 'stopped-copy', pid: process.pid, at: now }))
    const next = new ConnectionLock(file, () => now)
    assert.equal(await next.acquire(), true, 'no wait for the stale timeout')
    // A live owner in this process keeps it.
    const other = new ConnectionLock(file, () => now)
    assert.equal(await other.acquire(), false)
    // Released while another copy was still starting: that copy takes it.
    await next.release()
    assert.equal(await other.acquire(), true)
    await other.release()
  })
})

test('takeSetupCode: once, only for its manager, only 6 digits, not stale', async () => {
  await withDirs(async () => {
    const dir = process.env.OSB_ENROLLMENT_DIR!
    await mkdir(dir, { recursive: true })
    const file = join(dir, `setup-${createHash('sha256').update(HOST).digest('hex')}.json`)
    const put = (value: unknown, age = 0) =>
      writeFile(file, JSON.stringify(value)).then(() => {
        const when = new Date(Date.now() - age)
        return utimes(file, when, when)
      })

    await put({ origin: HOST, code: '042917' })
    assert.equal(await takeSetupCode(HOST), '042917')
    assert.equal(await takeSetupCode(HOST), null, 'used up')
    assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith('setup-')), [])

    await put({ origin: 'https://other.example.com', code: '042917' })
    assert.equal(await takeSetupCode(HOST), null)
    await put({ origin: HOST, code: '42917' })
    assert.equal(await takeSetupCode(HOST), null)
    await put({ origin: HOST, code: '042917' }, 20 * 60 * 1000)
    assert.equal(await takeSetupCode(HOST), null, 'stale')

    // Two processes racing: exactly one gets it.
    await put({ origin: HOST, code: '777777' })
    const both = await Promise.all([takeSetupCode(HOST), takeSetupCode(HOST)])
    assert.deepEqual(both.filter(Boolean), ['777777'])
  })
})