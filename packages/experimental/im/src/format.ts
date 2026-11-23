/**
 * Outbound IM text: Markdown as Telegram HTML or plain text, and chunking at a
 * platform's per-message rendered-character limit. A fenced code block stays one
 * block and is only split — with its fence reopened — when it alone is too large.
 * @module @deepseek-ai/dsh-im/format
 */

/** One Markdown document split into blocks: blank lines separate text, a fence is a block of its own. */
type ImFormatBlock =
  | { readonly kind: 'text'; readonly lines: readonly string[] }
  | { readonly kind: 'code'; readonly lang: string; readonly lines: readonly string[] }

/** One rendered part of a Markdown message: the platform markup and the plain-text fallback. */
interface ImFormatChunk {
  /** Rendered Telegram HTML. */
  readonly html: string
  /** Plain text of the same content. */
  readonly text: string
}

const FENCE_OPEN = /^```\S*\s*$/
const FENCE_CLOSE = /^```\s*$/
const CODE_SPAN = /`([^`]+)`/g
const LINK = /\[([^\]]*)\]\(([^)\s]+)\)/g
const BOLD = /\*\*([^*]+)\*\*/g
const BOLD_UNDERSCORE = /__([^_]+)__/g
const ITALIC = /\*([^*]+)\*/g
const ITALIC_UNDERSCORE = /\b_([^_]+)_\b/g
const STRIKE = /~~([^~]+)~~/g
/** A line that renders as nothing; only whitespace-only edge lines are trimmed. */
const BLANK_EDGE_LINE = /^[ \t\u3000\r]*$/

/**
 * Escape one text run for Telegram HTML.
 * @param text - raw text.
 * @returns the text with `&`, `<`, and `>` escaped.
 */
function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Render one Markdown line as Telegram HTML, keeping code-span content literal.
 * @param line - one Markdown line without a newline.
 * @returns the rendered HTML for that line.
 */
function inlineHtml(line: string): string {
  const spans = new Map<string, string>()
  const kept = line.replace(CODE_SPAN, (_all, code: string) => {
    const token = `\u0000${spans.size}\u0000`
    spans.set(token, `<code>${escapeHtml(code)}</code>`)
    return token
  })
  let html = escapeHtml(kept)
    .replace(LINK, (_all, label: string, url: string) => `<a href="${escapeHtml(url)}">${label}</a>`)
    .replace(BOLD, '<b>$1</b>')
    .replace(BOLD_UNDERSCORE, '<b>$1</b>')
    .replace(ITALIC, '<i>$1</i>')
    .replace(ITALIC_UNDERSCORE, '<i>$1</i>')
    .replace(STRIKE, '<s>$1</s>')
  for (const [token, rendered] of spans) html = html.replace(token, () => rendered)
  return html
}

/**
 * Render one Markdown line as plain text.
 * @param line - one Markdown line without a newline.
 * @returns the line with its inline markers removed.
 */
function inlinePlain(line: string): string {
  return line
    .replace(CODE_SPAN, '$1')
    .replace(LINK, (_all, label: string, url: string) => (label === url ? label : `${label} (${url})`))
    .replace(BOLD, '$1')
    .replace(BOLD_UNDERSCORE, '$1')
    .replace(ITALIC, '$1')
    .replace(ITALIC_UNDERSCORE, '$1')
    .replace(STRIKE, '$1')
}

/**
 * Split one Markdown document into text and fenced-code blocks.
 * @param markdown - the Markdown document.
 * @returns the blocks in document order; an unclosed fence runs to the end.
 */
function blocks(markdown: string): ImFormatBlock[] {
  const out: ImFormatBlock[] = []
  let buffer: string[] = []
  let code: string[] | undefined
  let lang = ''
  const flush = (): void => {
    if (buffer.length > 0) out.push({ kind: 'text', lines: buffer })
    buffer = []
  }
  for (const line of markdown.split('\n')) {
    if (code !== undefined) {
      if (FENCE_CLOSE.test(line)) {
        out.push({ kind: 'code', lang, lines: code })
        code = undefined
        continue
      }
      code.push(line)
      continue
    }
    if (FENCE_OPEN.test(line)) {
      flush()
      lang = line.slice(3).trim()
      code = []
      continue
    }
    if (line.trim() === '') flush()
    else buffer.push(line)
  }
  if (code !== undefined) out.push({ kind: 'code', lang, lines: code })
  flush()
  return out
}

/**
 * Render one block as Telegram HTML.
 * @param block - the block to render.
 * @returns the block's HTML.
 */
function renderHtml(block: ImFormatBlock): string {
  if (block.kind === 'code') {
    const lang = block.lang === '' ? '' : ` class="language-${escapeHtml(block.lang)}"`
    return `<pre><code${lang}>${escapeHtml(block.lines.join('\n'))}</code></pre>`
  }
  return block.lines.map(inlineHtml).join('\n')
}

/**
 * Render one block as plain text.
 * @param block - the block to render.
 * @returns the block's plain text.
 */
function renderPlain(block: ImFormatBlock): string {
  if (block.kind === 'code') return block.lines.join('\n')
  return block.lines.map(inlinePlain).join('\n')
}

/**
 * Count the characters a client renders, so an astral symbol counts once.
 * @param text - the text to measure.
 * @returns the number of characters.
 */
function points(text: string): number {
  return Array.from(text).length
}

/**
 * Split one block that alone exceeds the limit, rendering both faces as it goes.
 * @param block - the oversized block.
 * @param limit - the per-chunk rendered-character limit.
 * @returns chunks that each fit, with a code fence reopened around every part.
 */
function forceCut(block: ImFormatBlock, limit: number): ImFormatChunk[] {
  const chunks: ImFormatChunk[] = []
  if (block.kind === 'code') {
    const open = `<pre><code${block.lang === '' ? '' : ` class="language-${escapeHtml(block.lang)}"`}>`
    const close = '</code></pre>'
    const room = limit - points(open) - points(close)
    let body = block.lines.join('\n')
    while (body !== '') {
      const chars = Array.from(body)
      let at = Math.min(chars.length, Math.max(1, room))
      const newline = body.lastIndexOf('\n', at)
      if (newline > room / 2) at = newline
      const part = chars.slice(0, at).join('')
      chunks.push({ html: `${open}${escapeHtml(part)}${close}`, text: part })
      body = chars.slice(at).join('').replace(/^\n/, '')
    }
    return chunks
  }
  let html = ''
  let text = ''
  const flush = (): void => {
    if (html === '') return
    chunks.push({ html, text })
    html = ''
    text = ''
  }
  for (const line of block.lines) {
    const lineHtml = inlineHtml(line)
    const candidate = html === '' ? lineHtml : `${html}\n${lineHtml}`
    if (points(candidate) <= limit) {
      html = candidate
      text = text === '' ? inlinePlain(line) : `${text}\n${inlinePlain(line)}`
      continue
    }
    flush()
    let restHtml = lineHtml
    let restPlain = inlinePlain(line)
    while (points(restHtml) > limit) {
      const htmlChars = Array.from(restHtml)
      const plainChars = Array.from(restPlain)
      chunks.push({ html: htmlChars.slice(0, limit).join(''), text: plainChars.slice(0, limit).join('') })
      restHtml = htmlChars.slice(limit).join('')
      restPlain = plainChars.slice(limit).join('')
    }
    html = restHtml
    text = restPlain
  }
  flush()
  return chunks
}

/**
 * Drop whitespace-only lines at the very start and end of a message.
 * @param text - the message text.
 * @returns the text without blank edge lines.
 */
function withoutBlankEdges(text: string): string {
  const lines = text.split('\n')
  const firstContent = lines.findIndex(line => !BLANK_EDGE_LINE.test(line))
  if (firstContent === -1) return ''
  const lastOffset = lines.toReversed().findIndex(line => !BLANK_EDGE_LINE.test(line))
  if (firstContent === 0 && lastOffset === 0) return text
  const body = lines.slice(firstContent, lines.length - lastOffset).join('\n')
  return lastOffset > 0 && body.endsWith('\r') ? body.slice(0, -1) : body
}

/**
 * Render one Markdown document as Telegram HTML.
 * @param markdown - the Markdown document.
 * @returns the document with inline markup and fenced blocks rendered as Telegram HTML.
 */
export function toTelegramHtml(markdown: string): string {
  return blocks(markdown).map(renderHtml).join('\n')
}

/**
 * Render one Markdown document as plain text.
 * @param markdown - the Markdown document.
 * @returns the document with its Markdown markers removed.
 */
export function toPlain(markdown: string): string {
  return blocks(markdown).map(renderPlain).join('\n')
}

/**
 * Split one Markdown message for platforms that take Markdown as-is.
 * @param markdown - the Markdown document.
 * @param limit - the per-chunk character limit.
 * @returns chunks under the limit, split after the halfway point at a line or space when possible.
 */
export function chunkMarkdown(markdown: string, limit: number): string[] {
  const chunks: string[] = []
  let rest = withoutBlankEdges(markdown)
  if (rest.trim() === '') return chunks
  while (rest !== '') {
    if (points(rest) <= limit) {
      chunks.push(rest)
      break
    }
    let at = limit
    const newline = rest.lastIndexOf('\n', at)
    if (newline > limit / 2) at = newline
    else {
      const space = rest.lastIndexOf(' ', at)
      if (space > limit / 2) at = space
    }
    chunks.push(rest.slice(0, at))
    rest = rest.slice(at).replace(/^\s+/, '')
  }
  return chunks
}

/**
 * Split one Markdown message into Telegram-sized parts, each below the limit.
 * @param markdown - the Markdown document.
 * @param limit - the per-chunk rendered-character limit; the platform default is 4096.
 * @returns parts with the Telegram HTML and the plain-text fallback of the same content.
 */
export function chunkTelegram(markdown: string, limit = 4096): ImFormatChunk[] {
  const chunks: ImFormatChunk[] = []
  let html = ''
  let text = ''
  const flush = (): void => {
    if (html === '' && text === '') return
    chunks.push({ html, text })
    html = ''
    text = ''
  }
  for (const block of blocks(markdown)) {
    const blockHtml = renderHtml(block)
    const blockText = renderPlain(block)
    const candidate = html === '' ? blockHtml : `${html}\n${blockHtml}`
    if (points(candidate) <= limit) {
      html = candidate
      text = text === '' ? blockText : `${text}\n${blockText}`
      continue
    }
    flush()
    if (points(blockHtml) <= limit) {
      html = blockHtml
      text = blockText
      continue
    }
    chunks.push(...forceCut(block, limit))
  }
  flush()
  return chunks
}
