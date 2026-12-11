/** QQ Markdown: the subset the QQ open platform renders, derived from GFM Markdown. */
import { describe, expect, it } from 'vitest'
import { toQqMarkdown } from '../src/qq-markdown.ts'

describe('rendered Markdown', () => {
  it('passes headings, emphasis, lists, quotes, and links through', () => {
    const document = [
      '# Title',
      '',
      '**bold** *italic* __also bold__ ~~struck~~',
      '',
      '- one',
      '- two',
      '',
      '> quote',
      '',
      '1. first',
      '',
      '[link](https://example.com)',
    ].join('\n')
    expect(toQqMarkdown(document)).toBe(document)
  })
})

describe('tables', () => {
  it('renders one list item per row, each cell named by its column', () => {
    const document = '| name | role |\n| --- | --- |\n| Ada | pilot |\n| Bob | captain |'
    expect(toQqMarkdown(document)).toBe('- name：Ada；role：pilot\n- name：Bob；role：captain')
  })

  it('accepts a table whose rows only end with a pipe', () => {
    expect(toQqMarkdown('name | value |\n--- | --- |\na | b |')).toBe('- name：a；value：b')
  })

  it('accepts a table whose rows only start with a pipe', () => {
    expect(toQqMarkdown('| a | b\n| --- | ---\n| x | y')).toBe('- a：x；b：y')
  })

  it('leaves pipe rows that are not a table alone', () => {
    const rows = '| a | b |\n| x | y |'
    expect(toQqMarkdown(rows)).toBe(rows)
    const loose = 'name | value\n--- | ---\na | b'
    expect(toQqMarkdown(loose)).toBe(loose)
  })

  it('reads an escaped pipe inside a cell and leaves other backslashes', () => {
    const document = '| k | v |\n| --- | --- |\n| a \\| b | C:\\dir |'
    expect(toQqMarkdown(document)).toBe('- k：a | b；v：C:\\dir')
  })

  it('drops unnamed header cells and empty parts', () => {
    expect(toQqMarkdown('| name | |\n| --- | --- |\n| a | b | c |')).toBe('- name：a；b；c')
    expect(toQqMarkdown('|  |\n| --- |\n|  |')).toBe('- ')
  })

  it('skips a separator row without a table', () => {
    expect(toQqMarkdown('| --- |\ntext')).toBe('text')
  })

  it('keeps a stray pipe line', () => {
    expect(toQqMarkdown('| a | b |\n| --- | --- |\n| x | y |\n|\nend')).toBe('- a：x；b：y\n|\nend')
  })
})

describe('fenced code', () => {
  it('keeps a fenced block verbatim', () => {
    const document = '```\n| a | b |\n| --- | --- |\n![](/tmp/x.png)\n<b>hi</b>\n```'
    expect(toQqMarkdown(document)).toBe(document)
  })

  it('protects a tilde fence and its info string', () => {
    const document = '~~~js\n| a | b |\n~~~'
    expect(toQqMarkdown(document)).toBe(document)
  })

  it('protects every fence in one document', () => {
    const document = 'text\n```\n![](/tmp/a.png)\n```\nmid\n~~~\n<b>x</b>\n~~~\nend'
    expect(toQqMarkdown(document)).toBe(document)
  })

  it('treats a backtick fence whose info string holds a backtick as text', () => {
    const document = '``` js`x\nhi'
    expect(toQqMarkdown(document)).toBe(document)
  })

  it('closes a fence only with a run at least as long as its own', () => {
    const document = '````\n```\n| a | b |\n````'
    expect(toQqMarkdown(document)).toBe(document)
  })

  it('closes a fence only with its own marker', () => {
    const document = '```\ntext\n~~~\n```'
    expect(toQqMarkdown(document)).toBe(document)
  })

  it('keeps an unclosed fence through the end', () => {
    const document = '```\n| a | b |'
    expect(toQqMarkdown(document)).toBe(document)
  })

  it('does not read a code span inside a fence', () => {
    const document = '```\n`| a | b |`\n```'
    expect(toQqMarkdown(document)).toBe(document)
  })
})

describe('inline code', () => {
  it('keeps code spans verbatim', () => {
    const document = '`| a | b |` and `![](/tmp/x.png)` and `<b>x</b>`'
    expect(toQqMarkdown(document)).toBe(document)
  })

  it('keeps a double-backtick span with an inner backtick', () => {
    const document = '``a`b``'
    expect(toQqMarkdown(document)).toBe(document)
  })

  it('keeps an unclosed backtick as text', () => {
    expect(toQqMarkdown('`oops')).toBe('`oops')
  })

  it('does not close a span on an escaped backtick', () => {
    expect(toQqMarkdown('`a\\`')).toBe('`a`')
  })
})

describe('images', () => {
  it('replaces a local image with its alt text', () => {
    expect(toQqMarkdown('![adele](/tmp/a.png)')).toBe('［图片：adele］')
    expect(toQqMarkdown('![](/tmp/a.png)')).toBe('［图片］')
    expect(toQqMarkdown('![t](/tmp/a.png "title")')).toBe('［图片：t］')
  })

  it('keeps images QQ can fetch', () => {
    expect(toQqMarkdown('![x](https://example.com/a.png)')).toBe('![x](https://example.com/a.png)')
    expect(toQqMarkdown('![x](qqbot-media://abc)')).toBe('![x](qqbot-media://abc)')
  })
})

describe('HTML and line endings', () => {
  it('turns break markup into newlines', () => {
    expect(toQqMarkdown('a<br>b a<br/>b a<BR />b')).toBe('a\nb a\nb a\nb')
  })

  it('removes HTML tags but keeps an autolink', () => {
    expect(toQqMarkdown('<div>text</div> <b>bold</b> <https://example.com>')).toBe('text bold <https://example.com>')
  })

  it('normalizes CRLF and a lone carriage return', () => {
    expect(toQqMarkdown('a\r\nb\rc')).toBe('a\nb\nc')
  })

  it('restores an escaped backtick', () => {
    expect(toQqMarkdown('a \\`b\\` c')).toBe('a `b` c')
  })
})

describe('empty input', () => {
  it('returns an empty document for empty and non-string input', () => {
    const loose = toQqMarkdown as (value: unknown) => string
    expect(toQqMarkdown('')).toBe('')
    expect(loose(42)).toBe('')
    expect(loose(undefined)).toBe('')
  })
})
