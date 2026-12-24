// Optional stream compression for the manager WebSocket.
//
// The plugin offers the codecs its runtime supports in the
// `x-osb-compression` request header, best first. The manager answers with
// its choice in the same response header. Each side then keeps one
// compressor and one decompressor for the whole connection, like Discord's
// `zlib-stream`: a binary frame is the next flushed chunk of that stream, so
// JSON keys repeated across messages compress well. Text frames stay plain
// JSON. Small messages use them, and so does every message when the manager
// picked no codec.

import zlib from 'node:zlib'
import WebSocket from 'ws'

export const COMPRESSION_HEADER = 'x-osb-compression'
export const MAX_MESSAGE_BYTES = 2 * 1024 * 1024
/** Compressing shorter messages saves nothing, so they stay plain text. */
export const MIN_COMPRESSED_BYTES = 512

export type Codec = 'zstd-stream' | 'zlib-stream'

const ZSTD_LEVEL = 3
/** 256 KiB of shared history per direction, matching the manager. */
const ZSTD_WINDOW_LOG = 18
const ZSTD_MAX_WINDOW_LOG = 20

/** Codecs this runtime supports, best first. Node before 22.15 has no zstd. */
export function supportedCodecs(): Codec[] {
  return typeof zlib.createZstdCompress === 'function'
    ? ['zstd-stream', 'zlib-stream']
    : ['zlib-stream']
}

type Transform = zlib.Deflate | zlib.Inflate | zlib.ZstdCompress | zlib.ZstdDecompress

/**
 * One direction of the stream. Each chunk depends on the ones before it, so
 * messages are processed strictly one at a time and in order.
 */
class Pipe {
  private queue: Promise<unknown> = Promise.resolve()
  private broken = false

  constructor(
    private readonly stream: Transform,
    private readonly flushKind: number,
  ) {}

  run(input: Buffer): Promise<Buffer> {
    const result = this.queue.then(() => this.step(input))
    this.queue = result.catch(() => undefined)
    return result
  }

  private step(input: Buffer): Promise<Buffer> {
    if (this.broken) return Promise.reject(new Error('Compression stream failed'))
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      const cleanup = () => {
        this.stream.off('data', onData)
        this.stream.off('error', fail)
      }
      const fail = (error: Error) => {
        cleanup()
        this.broken = true
        this.stream.destroy()
        reject(error)
      }
      const onData = (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_MESSAGE_BYTES) fail(new Error('Decompressed message is too large'))
        else chunks.push(chunk)
      }
      this.stream.on('data', onData)
      this.stream.once('error', fail)
      this.stream.write(input)
      this.stream.flush(this.flushKind, () => {
        cleanup()
        resolve(Buffer.concat(chunks))
      })
    })
  }
}

export class CompressionStream {
  private readonly encoder: Pipe
  private readonly decoder: Pipe

  constructor(readonly codec: Codec) {
    const c = zlib.constants
    if (codec === 'zstd-stream') {
      const encoder = zlib.createZstdCompress({
        params: {
          [c.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
          [c.ZSTD_c_windowLog]: ZSTD_WINDOW_LOG,
        },
      })
      const decoder = zlib.createZstdDecompress({
        params: { [c.ZSTD_d_windowLogMax]: ZSTD_MAX_WINDOW_LOG },
      })
      this.encoder = new Pipe(encoder, c.ZSTD_e_flush)
      this.decoder = new Pipe(decoder, c.ZSTD_e_flush)
    } else {
      // A sync flush ends each chunk on a byte boundary but keeps the history.
      this.encoder = new Pipe(zlib.createDeflate(), c.Z_SYNC_FLUSH)
      this.decoder = new Pipe(zlib.createInflate(), c.Z_SYNC_FLUSH)
    }
  }

  compress(text: string): Promise<Buffer> {
    return this.encoder.run(Buffer.from(text))
  }

  async decompress(chunk: Buffer): Promise<string> {
    return (await this.decoder.run(chunk)).toString()
  }
}

/**
 * JSON messages over one socket, compressed when the manager accepted a
 * codec. Sends and receives each keep their order.
 */
export class Channel {
  private stream: CompressionStream | null = null
  private outgoing: Promise<void> = Promise.resolve()
  private incoming: Promise<void> = Promise.resolve()
  private queuedBytes = 0

  get pendingBytes(): number {
    return this.queuedBytes + this.socket.bufferedAmount
  }

  constructor(
    readonly socket: WebSocket,
    private readonly offer: Codec[],
  ) {}

  get codec(): Codec | null {
    return this.stream?.codec ?? null
  }

  /** Reads the manager's choice from the upgrade response. */
  accept(header: string | string[] | undefined): void {
    const codec = this.offer.find((name) => name === header)
    if (codec) this.stream = new CompressionStream(codec)
  }

  send(value: unknown): void {
    this.sendText(JSON.stringify(value))
  }

  sendText(text: string): void {
    const stream = this.stream
    const size = Buffer.byteLength(text)
    this.queuedBytes += size
    this.outgoing = this.outgoing
      .then(async () => {
        if (this.socket.readyState !== WebSocket.OPEN) return
        const data = stream && size >= MIN_COMPRESSED_BYTES ? await stream.compress(text) : text
        if (this.socket.readyState === WebSocket.OPEN) this.socket.send(data)
      })
      .catch(() => this.socket.close(1011, 'Compression failed'))
      .finally(() => {
        this.queuedBytes -= size
      })
  }

  /** Calls `handle` with each parsed message, in arrival order. */
  receive(data: WebSocket.RawData, isBinary: boolean, handle: (frame: unknown) => void): void {
    this.incoming = this.incoming
      .then(async () => {
        let text: string
        if (!isBinary) {
          text = data.toString()
        } else if (this.stream) {
          text = await this.stream.decompress(toBuffer(data))
        } else {
          this.socket.close(1003, 'Unexpected binary frame')
          return
        }
        let frame: unknown
        try {
          frame = JSON.parse(text)
        } catch {
          return
        }
        handle(frame)
      })
      // A chunk that does not decompress breaks the shared stream.
      .catch(() => this.socket.close(1007, 'Invalid compressed frame'))
  }
}

function toBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data)
}
