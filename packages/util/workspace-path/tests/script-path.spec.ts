/** Script detection by path, shared by the Skills tab and the installer. */
import { describe, expect, it } from 'vitest'
import { isScriptPath } from '../src/script-path.ts'

describe('isScriptPath', () => {
  it.each([
    ['run.sh', true],
    ['scripts/setup', true],
    ['bin/tool', true],
    ['SKILL.md', false],
    ['reference/notes.txt', false],
    ['no-extension', false],
    ['tools/Run.PS1', true],
    ['docs/bin', false],
  ])('classifies %s as a script: %s', (path, expected) => {
    expect(isScriptPath(path)).toBe(expected)
  })
})
