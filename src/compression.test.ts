import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import WebSocket, { WebSocketServer } from 'ws'
import {
  Channel,
  COMPRESSION_HEADER,
  CompressionStream,
  MAX_MESSAGE_BYTES,
  supportedCodecs,
  type Codec,
} from './compression.js'

const response = (id: number) =>
  JSON.stringify({
    type: 'response',
    id: String(id),
    result: Array(20).fill({ title: 'Fix login', directory: '/home/me/project' }),
  })

test('prefers zstd and always offers zlib', () => {
  const codecs = supportedCodecs()
  assert.equal(codecs.at(-1), 'zlib-stream')
  assert.equal(codecs[0], 'zstd-stream')
})

for (const codec of ['zstd-stream', 'zlib-stream'] as Codec[]) {
  test(`${codec}: messages share one stream`, async () => {
    const sender = new CompressionStream(codec)
    const receiver = new CompressionStream(codec)
    const first = await sender.compress(response(1))
    const second = await sender.compress(response(2))
    assert.ok(first.length < response(1).length / 4)
    assert.ok(second.length < first.length, 'history from the first message helps')
    assert.equal(await receiver.decompress(first), response(1))
    assert.equal(await receiver.decompress(second), response(2))
  })

  test(`${codec}: rejects oversized and corrupt input`, async () => {
    const bomb = await new CompressionStream(codec).compress(' '.repeat(MAX_MESSAGE_BYTES + 1))
    await assert.rejects(new CompressionStream(codec).decompress(bomb))
    await assert.rejects(new CompressionStream(codec).decompress(Buffer.from('not compressed')))
  })
}

test('channel keeps order and compresses only large messages', async (t) => {
  const server = new WebSocketServer({ port: 0 })
  t.after(() => server.close())
  server.on('headers', (headers) => headers.push(`${COMPRESSION_HEADER}: zlib-stream`))
  const received: { binary: boolean; text: string }[] = []
  const peer = new CompressionStream('zlib-stream')
  server.on('connection', (socket) => {
    socket.on('message', async (data, binary) => {
      // Decompress in arrival order, like the manager does.
      const text = binary ? peer.decompress(data as Buffer) : Promise.resolve(data.toString())
      received.push({ binary, text: await text })
    })
  })
  await once(server, 'listening')

  const port = (server.address() as AddressInfo).port
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const channel = new Channel(ws, ['zstd-stream', 'zlib-stream'])
  ws.on('upgrade', (res) => channel.accept(res.headers[COMPRESSION_HEADER]))
  await once(ws, 'open')
  assert.equal(channel.codec, 'zlib-stream')

  channel.send({ type: 'settings_applied', revision: 1 })
  for (let id = 0; id < 5; id++) channel.sendText(response(id))
  while (received.length < 6) await new Promise((r) => setTimeout(r, 10))
  ws.close()

  assert.deepEqual(
    received.map((m) => m.binary),
    [false, true, true, true, true, true],
  )
  assert.deepEqual(
    received.slice(1).map((m) => m.text),
    [0, 1, 2, 3, 4].map(response),
  )
})

test('channel stays plain when the manager picks no codec', async (t) => {
  const server = new WebSocketServer({ port: 0 })
  t.after(() => server.close())
  const binary = new Promise<boolean>((resolve) =>
    server.on('connection', (socket) => socket.on('message', (_d, isBinary) => resolve(isBinary))),
  )
  await once(server, 'listening')

  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`)
  const channel = new Channel(ws, supportedCodecs())
  ws.on('upgrade', (res) => channel.accept(res.headers[COMPRESSION_HEADER]))
  await once(ws, 'open')
  channel.sendText(response(1))
  assert.equal(await binary, false)
  assert.equal(channel.codec, null)
  ws.close()
})
