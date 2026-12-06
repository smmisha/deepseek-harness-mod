/**
 * Differential check of the worker's `node:buffer` UTF-8 conversions against Node.
 */
import { createRequire } from 'node:module'
import { afterAll, expect, it, vi } from 'vitest'

// The worker bundle resolves `buffer` to the npm package, while Vitest maps it to Node's built-in module.
// Mock that module so the shim patches the npm package and Node's own Buffer stays the unmodified reference.
const require = createRequire(import.meta.url)
const NodeBuffer = (require('node:buffer') as typeof import('node:buffer')).Buffer
vi.mock('node:buffer', () => require('buffer/') as object)

const ambient = globalThis.Buffer
const { Buffer: WorkerBuffer } = await import('@deepseek-ai/dsh-experimental-webworker-runtime/src/node/builtin_modules/implemented/buffer.ts')
afterAll(() => {
  Object.defineProperty(globalThis, 'Buffer', { value: ambient, writable: true, configurable: true })
})

it('tests the npm package against an unmodified Node reference', () => {
  expect(WorkerBuffer).not.toBe(NodeBuffer)
  expect(NodeBuffer.from('\uFEFF').toString()).toBe('\uFEFF')
})

const STRINGS = ['', 'a', '中文字符串', '\uFEFFbom', 'lone \uD800 high', 'lone \uDC00 low', '😀 pair', 'x'.repeat(100_000)]
const BYTES = [
  [0xEF, 0xBB, 0xBF, 0x61],
  [0xC3],
  [0xE4, 0xB8],
  [0xF0, 0x9F, 0x98],
  [0xED, 0xA0, 0x80],
  [0xC0, 0x80],
  [0xFF, 0xFE, 0x61],
  [0x61, 0xF4, 0x90, 0x80, 0x80, 0x62],
]
// Node matches encoding names case-insensitively; its type lists lower-case names only.
const UTF8_NAMES = [undefined, 'utf8', 'utf-8', 'UTF-8'].map(name => name as BufferEncoding | undefined)

it('encodes UTF-8 strings to the bytes Node produces', () => {
  for (const value of STRINGS) {
    for (const encoding of UTF8_NAMES) {
      expect(WorkerBuffer.isBuffer(WorkerBuffer.from(value, encoding))).toBe(true)
      expect([...WorkerBuffer.from(value, encoding)]).toEqual([...NodeBuffer.from(value, encoding)])
    }
  }
})

it('decodes UTF-8 bytes to the string Node produces', () => {
  for (const bytes of [...BYTES, ...STRINGS.map(value => [...NodeBuffer.from(value)])]) {
    const buffer = WorkerBuffer.from(bytes)
    for (const encoding of UTF8_NAMES) {
      expect(buffer.toString(encoding)).toBe(NodeBuffer.from(bytes).toString(encoding))
    }
    expect(buffer.toLocaleString()).toBe(NodeBuffer.from(bytes).toString())
  }
})

it('reads, writes and sizes base64url the way Node does', () => {
  const samples = [[], [0xFB], [0xFB, 0xFF], [0xFB, 0xFF, 0xFE], [0, 1, 2, 3, 4], Array.from({ length: 256 }, (_, index) => index)]
  for (const bytes of samples) {
    const text = NodeBuffer.from(bytes).toString('base64url')
    expect(WorkerBuffer.from(bytes).toString('base64url')).toBe(text)
    expect([...WorkerBuffer.from(text, 'base64url')]).toEqual([...NodeBuffer.from(text, 'base64url')])
    expect(WorkerBuffer.byteLength(text, 'base64url')).toBe(NodeBuffer.byteLength(text, 'base64url'))
  }
  // Decoding accepts either alphabet and padding, and the encoding name is case-insensitive.
  expect([...WorkerBuffer.from('+/8=', 'base64url')]).toEqual([...NodeBuffer.from('+/8=', 'base64url')])
  expect([...WorkerBuffer.from('-_8', 'BASE64URL' as BufferEncoding)]).toEqual([...NodeBuffer.from('-_8', 'BASE64URL' as BufferEncoding)])
  expect(WorkerBuffer.from([1, 2, 3, 4, 5]).toString('base64url', 1, 4)).toBe(NodeBuffer.from([1, 2, 3, 4, 5]).toString('base64url', 1, 4))
  expect(WorkerBuffer.isEncoding('base64url')).toBe(true)
  expect(WorkerBuffer.isEncoding('nope')).toBe(false)
  const written = WorkerBuffer.alloc(5)
  const reference = NodeBuffer.alloc(5)
  expect(written.write('-_8', 1, 'base64url')).toBe(reference.write('-_8', 1, 'base64url'))
  expect([...written]).toEqual([...reference])
  // The text to write is not an encoding name, even when it spells one.
  expect(WorkerBuffer.alloc(9).write('base64url')).toBe(NodeBuffer.alloc(9).write('base64url'))
})

it('keeps the package conversions for other encodings and ranges', () => {
  expect([...WorkerBuffer.from('ÿa', 'latin1')]).toEqual([0xFF, 0x61])
  expect([...WorkerBuffer.from('ff61', 'hex')]).toEqual([0xFF, 0x61])
  expect(WorkerBuffer.from('中文').toString('hex')).toBe(NodeBuffer.from('中文').toString('hex'))
  expect(WorkerBuffer.from('a中b').toString('utf8', 1, 4)).toBe('中')
  const view = new Uint8Array([0x61, 0x62, 0x63]).buffer
  expect(WorkerBuffer.from(view, 1, 1).toString()).toBe('b')
})
