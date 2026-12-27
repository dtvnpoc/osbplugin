import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Plugin } from '@opencode/plugin'
import { callOpenCode } from './opencode-api.js'
import { CHUNK, openTransfers } from './transfer.js'

test('a session larger than one socket message exports and imports in pieces', async () => {
  const root = await mkdtemp(join(tmpdir(), 'osb-transfer-'))
  const previous = process.env.XDG_STATE_HOME
  // About 3.3 MiB of messages: over the old 1.5 MiB relay limit.
  const exported = {
    info: { id: 'ses_big', title: 'Big' },
    messages: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, text: 'é'.repeat(45_000) })),
  }
  let imported: any
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'GET' && req.url === '/api/experimental/session/ses_big/export')
        return res.end(JSON.stringify({ data: exported }))
      if (req.method === 'GET') {
        res.statusCode = 404
        return res.end('{}')
      }
      if (req.url === '/api/experimental/session/import') {
        imported = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        return res.end(JSON.stringify({ data: { id: 'ses_new' } }))
      }
      res.statusCode = 404
      res.end('{}')
    })
  })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address && typeof address !== 'string')
    process.env.XDG_STATE_HOME = root
    await mkdir(join(root, 'opencode'))
    await writeFile(
      join(root, 'opencode', 'service.json'),
      JSON.stringify({ pid: process.pid, url: `http://127.0.0.1:${address.port}`, password: 'p' }),
    )
    const ctx = { location: { directory: root } } as unknown as Plugin.Context
    const call = (method: string, params: Record<string, unknown>) =>
      callOpenCode(ctx, method, params) as Promise<any>

    const started = await call('transfer.export', { sessionID: 'ses_big' })
    assert.ok(started.size > 3 * 1024 * 1024)
    assert.equal(started.chunk, CHUNK)
    const pieces: Buffer[] = []
    for (let at = 0, done = false; !done; ) {
      const piece = await call('transfer.read', { transferID: started.transferID, offset: at })
      const bytes = Buffer.from(piece.data, 'base64')
      assert.ok(piece.data.length < 1.1 * 1024 * 1024, 'each piece fits in a socket message')
      pieces.push(bytes)
      at += bytes.length
      done = piece.done
    }
    assert.ok(pieces.length >= 5)
    const file = Buffer.concat(pieces)
    assert.deepEqual(JSON.parse(file.toString('utf8')).data, exported)
    await assert.rejects(call('transfer.read', { transferID: started.transferID, offset: 0 }), /expired/)

    let transferID: string | undefined
    for (let at = 0; at < file.length; at += CHUNK) {
      const result = await call('transfer.write', {
        ...(transferID ? { transferID } : {}),
        offset: at,
        data: file.subarray(at, at + CHUNK).toString('base64'),
      })
      transferID = result.transferID
      assert.equal(result.size, Math.min(at + CHUNK, file.length))
    }
    await assert.rejects(
      call('transfer.write', { transferID, offset: 5, data: 'AAAA' }),
      /out of order/,
    )
    const result = await call('transfer.import', { transferID, directory: '/work/target' })
    assert.equal(result.status, 200)
    assert.equal(result.data.data.id, 'ses_new')
    assert.deepEqual(imported, { ...exported, location: { directory: '/work/target' } })
    assert.equal(openTransfers(), 0, 'nothing is kept after a finished transfer')

    await assert.rejects(call('transfer.export', { sessionID: 'missing' }), /no longer exists/)
    const bad = await call('transfer.write', { offset: 0, data: Buffer.from('{"x":1}').toString('base64') })
    await assert.rejects(
      call('transfer.import', { transferID: bad.transferID, directory: '/w' }),
      /session info and messages/,
    )
    await assert.rejects(call('transfer.import', { transferID: 'nope', directory: '/w' }), /expired/)
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})
