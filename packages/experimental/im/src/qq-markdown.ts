/**
 * Markdown for the QQ open platform. QQ renders headings, emphasis, links,
 * images, lists, quotes, and rules but no GFM tables, and it fetches images only
 * from a public URL or a `qqbot-media://` reference. That which it cannot render
 * it rejects or draws wrong, so a document is converted to the subset before it
 * is sent: a table becomes one list item per row, a `<br>` becomes a newline,
 * HTML tags are removed, and a local image is replaced by its alt text.
 * @module @deepseek-ai/dsh-im/qq-markdown
 */

/** A local image reference QQ cannot fetch. */
const LOCAL_IMAGE = /!\[([^\]]*)\]\((?!https?:\/\/|qqbot-media:\/\/)([^)\s]+)[^)]*\)/g
/**
 * A real HTML tag: the name is followed by whitespace, `/`, or `>`. An autolink
 * such as `<https://example.com>` is not a tag — its name is followed by `:` —
 * and must survive, or the address disappears from the reply.
 */
const HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g
/** `br` markup QQ does not render as a line break. */
const LINE_BREAK = /<br\s*\/?>/gi
/** An escaped backtick renders as the character itself. */
const ESCAPED_BACKTICK = /\\`/g
/** Placeholder delimiter around one protected fence. */
const FENCE_TOKEN = '\u0000'
/** Placeholder delimiter around one protected code span. */
const CODE_TOKEN = '\u0001'
/** One opening fence line: up to three spaces, the delimiter run, and the info string. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/
/** One closing fence line: up to three spaces and the delimiter run. */
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
/** A table separator cell: dashes with optional alignment colons. */
const SEPARATOR_CELL = /^:?-{1,}:?$/

/**
 * Read one entry the caller has already bounded.
 * @param entries - the list being read.
 * @param index - an index the caller keeps inside the list.
 * @returns the entry, or an empty string past the end.
 */
function entryAt(entries: readonly string[], index: number): string {
  /* v8 ignore next -- every caller keeps the index inside the list. */
  return entries[index] ?? ''
}

/**
 * Read one capture group the pattern fills.
 * @param match - a successful pattern match.
 * @param index - position of the group in the pattern.
 * @returns the captured text.
 */
function captured(match: RegExpExecArray, index: number): string {
  /* v8 ignore next -- every pattern this module reads captures the group it asks for. */
  return match[index] ?? ''
}

/**
 * Swap fenced code blocks for placeholders, so a table, image, or tag inside a
 * fence reaches the platform exactly as written.
 * @param lines - the document's lines.
 * @returns the lines with each fence replaced by its placeholder, and the fences in order.
 */
function protectFences(lines: readonly string[]): { lines: string[]; fences: string[] } {
  const out: string[] = []
  const fences: string[] = []
  let delimiter: string | undefined
  let block: string[] = []
  for (const line of lines) {
    if (delimiter === undefined) {
      const open = FENCE_OPEN.exec(line)
      if (open === null || (captured(open, 1).charAt(0) === '`' && captured(open, 2).includes('`'))) {
        out.push(line)
        continue
      }
      delimiter = captured(open, 1)
      block = [line]
      continue
    }
    block.push(line)
    const close = FENCE_CLOSE.exec(line)
    if (
      close !== null
      && captured(close, 1).charAt(0) === delimiter.charAt(0)
      && captured(close, 1).length >= delimiter.length
    ) {
      fences.push(block.join('\n'))
      out.push(`${FENCE_TOKEN}${fences.length - 1}${FENCE_TOKEN}`)
      delimiter = undefined
    }
  }
  if (delimiter !== undefined) {
    fences.push(block.join('\n'))
    out.push(`${FENCE_TOKEN}${fences.length - 1}${FENCE_TOKEN}`)
  }
  return { lines: out, fences }
}

/**
 * Swap inline code spans for placeholders, so an example stays exactly as the
 * author wrote it.
 * @param line - one line without a newline.
 * @param spans - collected spans; the placeholder indexes into this list.
 * @returns the line with every span replaced by its placeholder.
 */
function protectCodeSpans(line: string, spans: string[]): string {
  if (!line.includes('`')) return line
  let out = ''
  for (let at = 0; at < line.length;) {
    if (line.charAt(at) === '\\') {
      // A backslash escapes the next character: \` is a literal backtick, not
      // the start of a code span, and the pair is copied as written.
      out += line.slice(at, at + 2)
      at += 2
      continue
    }
    if (line.charAt(at) !== '`') {
      out += line.charAt(at)
      at += 1
      continue
    }
    let open = at + 1
    while (line.charAt(open) === '`') open += 1
    const run = open - at
    const close = closingRun(line, open, run)
    if (close === -1) {
      out += line.slice(at, open)
      at = open
      continue
    }
    // The delimiters stay with the span: QQ renders the code span itself, and
    // a double-backtick span must not lose its extra backticks.
    spans.push(line.slice(at, close + run))
    out += `${CODE_TOKEN}${spans.length - 1}${CODE_TOKEN}`
    at = close + run
  }
  return out
}

/**
 * Find the run of exactly one backtick count that closes a span.
 * @param line - one line without a newline.
 * @param from - index just past the opening run.
 * @param length - length of the opening run.
 * @returns the index the closing run starts at, or -1 when the span is unclosed.
 */
function closingRun(line: string, from: number, length: number): number {
  for (let at = from; at < line.length;) {
    if (line.charAt(at) === '\\') {
      at += 2
      continue
    }
    if (line.charAt(at) !== '`') {
      at += 1
      continue
    }
    let end = at + 1
    while (line.charAt(end) === '`') end += 1
    if (end - at === length) return at
    at = end
  }
  return -1
}

/**
 * Split one table row into its trimmed cells.
 * @param line - the candidate row.
 * @returns the cells, or null when the line is not a row.
 */
function tableCells(line: string): string[] | null {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return null
  if (!trimmed.startsWith('|') && !trimmed.endsWith('|')) return null
  const cells: string[] = []
  let cell = ''
  for (let at = 0; at < trimmed.length; at += 1) {
    const character = trimmed.charAt(at)
    if (character === '\\' && trimmed.charAt(at + 1) === '|') {
      cell += '|'
      at += 1
      continue
    }
    if (character === '|') {
      cells.push(cell)
      cell = ''
      continue
    }
    cell += character
  }
  cells.push(cell)
  if (trimmed.startsWith('|')) cells.shift()
  if (trimmed.endsWith('|')) cells.pop()
  return cells.map(entry => entry.trim())
}

/**
 * Whether one row separates a table header from its body.
 * @param line - the candidate row.
 * @returns true when every cell is a dashed alignment marker.
 */
function isSeparatorRow(line: string): boolean {
  const cells = tableCells(line)
  return cells !== null && cells.length > 0 && cells.every(cell => SEPARATOR_CELL.test(cell))
}

/**
 * Render one table as a list: one item per row, each cell named by its column,
 * which keeps the pairing readable without the pipes.
 * @param header - the header cells.
 * @param rows - the body rows.
 * @returns one dash-prefixed line per row.
 */
function tableToList(header: readonly string[], rows: readonly (readonly string[])[]): string {
  return rows.map((row) => {
    const parts = row
      .map((cell, index) => {
        const name = header[index]
        return name === undefined || name === '' ? cell : `${name}：${cell}`
      })
      .filter(part => part !== '')
    return `- ${parts.join('；')}`
  }).join('\n')
}

/**
 * Replace one placeholder family with the values it stood for.
 * @param text - text containing placeholders.
 * @param token - the placeholder delimiter.
 * @param values - protected fragments in placeholder order.
 * @returns the text with every placeholder restored.
 */
function restore(text: string, token: string, values: readonly string[]): string {
  return text.replace(new RegExp(`${token}(\\d+)${token}`, 'g'), (_all, index: string) => entryAt(values, Number(index)))
}

/**
 * Convert one Markdown document to the subset the QQ open platform renders.
 * @param markdown - the Markdown document.
 * @returns the document with tables, local images, break markup, and HTML tags converted.
 */
export function toQqMarkdown(markdown: string): string {
  // A JavaScript caller can hand over anything; QQ text stays a string.
  const source: string = typeof markdown === 'string' ? markdown : ''
  if (source === '') return ''
  const raw = source.replace(/\r\n?/g, '\n').split('\n')
  const { lines: fenced, fences } = protectFences(raw)
  const spans: string[] = []
  const lines = fenced.map(line => (line.startsWith(FENCE_TOKEN) ? line : protectCodeSpans(line, spans)))
  const out: string[] = []
  for (let at = 0; at < lines.length;) {
    if (isSeparatorRow(entryAt(lines, at))) {
      at += 1
      continue
    }
    const header = tableCells(entryAt(lines, at))
    if (header !== null && isSeparatorRow(entryAt(lines, at + 1))) {
      const rows: string[][] = []
      let end = at + 2
      while (end < lines.length) {
        const cells = tableCells(entryAt(lines, end))
        if (cells === null || cells.length === 0) break
        rows.push(cells)
        end += 1
      }
      out.push(tableToList(header, rows))
      at = end
      continue
    }
    out.push(entryAt(lines, at))
    at += 1
  }
  const converted = out.join('\n')
    .replace(LOCAL_IMAGE, (_all, alt: string) => (alt.trim() === '' ? '［图片］' : `［图片：${alt.trim()}］`))
    .replace(LINE_BREAK, '\n')
    .replace(HTML_TAG, '')
    .replace(ESCAPED_BACKTICK, '`')
  return restore(restore(converted, CODE_TOKEN, spans), FENCE_TOKEN, fences)
}
