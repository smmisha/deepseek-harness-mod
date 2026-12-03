import { describe, expect, it } from 'vitest'
import { chunkMarkdown, chunkTelegram, toPlain, toTelegramHtml } from '../src/format.ts'

describe('toTelegramHtml', () => {
  it('escapes HTML special characters', () => {
    expect(toTelegramHtml('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d')
  })

  it('keeps markers inside code spans literal', () => {
    expect(toTelegramHtml('use `a<b> **x**` here')).toBe('use <code>a&lt;b&gt; **x**</code> here')
    expect(toTelegramHtml('`one` and `two`')).toBe('<code>one</code> and <code>two</code>')
  })

  it('renders bold, italic, and strike markers', () => {
    expect(toTelegramHtml('**bold** __bold__ *it* _it_ ~~gone~~'))
      .toBe('<b>bold</b> <b>bold</b> <i>it</i> <i>it</i> <s>gone</s>')
  })

  it('renders links with an escaped href', () => {
    // The label text is escaped first, so the href escaping runs over the already escaped URL.
    expect(toTelegramHtml('[site](https://x.test/?a=1&b=2)'))
      .toBe('<a href="https://x.test/?a=1&amp;amp;b=2">site</a>')
  })

  it('renders a fenced block as preformatted code', () => {
    expect(toTelegramHtml('```ts\nconst a = 1 < 2\n```'))
      .toBe('<pre><code class="language-ts">const a = 1 &lt; 2</code></pre>')
    expect(toTelegramHtml('```\nplain & text\n```'))
      .toBe('<pre><code>plain &amp; text</code></pre>')
  })

  it('joins blocks that blank lines separated', () => {
    expect(toTelegramHtml('first\n\nsecond')).toBe('first\nsecond')
  })

  it('keeps an unclosed fence as a code block', () => {
    expect(toTelegramHtml('```js\nlet x = 1')).toBe('<pre><code class="language-js">let x = 1</code></pre>')
  })

  it('renders empty input as nothing', () => {
    expect(toTelegramHtml('')).toBe('')
  })
})

describe('toPlain', () => {
  it('removes inline markers', () => {
    expect(toPlain('**bold** _it_ *it* __b__ ~~s~~ `code`')).toBe('bold it it b s code')
  })

  it('keeps a link target when it differs from the label', () => {
    expect(toPlain('[label](https://x.test)')).toBe('label (https://x.test)')
  })

  it('drops a link target that repeats the label', () => {
    expect(toPlain('[same](same)')).toBe('same')
  })

  it('renders a fenced block body without its fences', () => {
    expect(toPlain('```js\nlet a = 1\n```\n\ntext')).toBe('let a = 1\ntext')
  })

  it('renders empty input as nothing', () => {
    expect(toPlain('')).toBe('')
  })
})

describe('chunkMarkdown', () => {
  it('returns no chunk for empty or whitespace-only input', () => {
    expect(chunkMarkdown('', 10)).toEqual([])
    expect(chunkMarkdown(' \n\t\n', 10)).toEqual([])
  })

  it('trims blank edge lines', () => {
    expect(chunkMarkdown('\n\nhello\n\n', 10)).toEqual(['hello'])
  })

  it('drops a carriage return left by a CRLF ending', () => {
    expect(chunkMarkdown('hello\r\n', 10)).toEqual(['hello'])
  })

  it('keeps a message that fits in one chunk', () => {
    expect(chunkMarkdown('hello', 10)).toEqual(['hello'])
  })

  it('splits at a newline after the halfway point', () => {
    expect(chunkMarkdown('aaaa\nbbbbbb', 5)).toEqual(['aaaa', 'bbbbb', 'b'])
  })

  it('splits at a space after the halfway point', () => {
    expect(chunkMarkdown('aaa bbbbbbb', 5)).toEqual(['aaa', 'bbbbb', 'bb'])
  })

  it('hard-cuts a run with no break near the limit', () => {
    expect(chunkMarkdown('abcdefghijklmno', 5)).toEqual(['abcde', 'fghij', 'klmno'])
  })
})

describe('chunkTelegram', () => {
  it('returns no part for empty or whitespace-only input', () => {
    expect(chunkTelegram('')).toEqual([])
    expect(chunkTelegram('   ', 10)).toEqual([])
  })

  it('returns one part for a message below the default limit', () => {
    expect(chunkTelegram('hello')).toEqual([{ html: 'hello', text: 'hello' }])
  })

  it('combines blocks that fit one part', () => {
    expect(chunkTelegram('a\n\nb', 10)).toEqual([{ html: 'a\nb', text: 'a\nb' }])
  })

  it('starts a new part when the combined blocks exceed the limit', () => {
    expect(chunkTelegram('aaaaa\n\nbbbbb', 10)).toEqual([
      { html: 'aaaaa', text: 'aaaaa' },
      { html: 'bbbbb', text: 'bbbbb' },
    ])
  })

  it('cuts an over-long line and keeps the preceding block', () => {
    expect(chunkTelegram('ok\n\nabcdefghijkl', 10)).toEqual([
      { html: 'ok', text: 'ok' },
      { html: 'abcdefghij', text: 'abcdefghij' },
      { html: 'kl', text: 'kl' },
    ])
  })

  it('cuts one over-long line into pieces of the limit', () => {
    expect(chunkTelegram('abcdefghijklmnopqrstuvwxyz', 10)).toEqual([
      { html: 'abcdefghij', text: 'abcdefghij' },
      { html: 'klmnopqrst', text: 'klmnopqrst' },
      { html: 'uvwxyz', text: 'uvwxyz' },
    ])
  })

  it('keeps fitting lines of an oversized block together', () => {
    expect(chunkTelegram('aa\nbb\ncccccccccccc', 12)).toEqual([
      { html: 'aa\nbb', text: 'aa\nbb' },
      { html: 'cccccccccccc', text: 'cccccccccccc' },
    ])
  })

  it('reopens the fence of an oversized code block at a newline', () => {
    expect(chunkTelegram('```\naaaaa\nbbbbb\nccccc\n```', 40)).toEqual([
      { html: '<pre><code>aaaaa\nbbbbb</code></pre>', text: 'aaaaa\nbbbbb' },
      { html: '<pre><code>ccccc</code></pre>', text: 'ccccc' },
    ])
  })

  it('reopens a language fence when the whole body is one run', () => {
    expect(chunkTelegram('```js\nxxxxxxxxxxxxxxxxxxxx\n```', 60)).toEqual([
      { html: '<pre><code class="language-js">xxxxxxxxxxxxxxxx</code></pre>', text: 'xxxxxxxxxxxxxxxx' },
      { html: '<pre><code class="language-js">xxxx</code></pre>', text: 'xxxx' },
    ])
  })

  it('keeps an oversized code block from leaking its fence', () => {
    const parts = chunkTelegram('```\nline one\nline two\n```', 30)
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts) expect(part.html).toBe(`<pre><code>${part.text}</code></pre>`)
  })
})
