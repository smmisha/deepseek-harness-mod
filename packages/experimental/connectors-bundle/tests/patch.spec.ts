/** The bundle ships exactly the client row it depends on. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import * as host from '../src/index.ts'

it('inserts the connectors client package its dependency names', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>
  }
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  expect(Object.keys(host)).toEqual([])
  expect(patch).toContain('id: connectors')
  expect(patch).toContain(`name: '${Object.keys(manifest.dependencies)[0]}'`)
  expect(manifest.dependencies['@deepseek-ai/dsh-client-ui-connectors']).toBe('workspace:*')
})
