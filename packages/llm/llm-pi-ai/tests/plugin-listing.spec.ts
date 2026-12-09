/** The plugin's own served-model listing: it follows a route's listing and logs what it skipped or could not read. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '../src/index.ts'

/** A listed chat model the installed catalog does not know. */
const UNKNOWN_ENTRY = {
  id: 'deepseek-v5-preview',
  recommended_api: 'chat-completions',
  api: { 'chat-completions': { base_url: 'https://gateway.example.test/openai/v1' } },
  limit: { context: 500_000, output: 64_000 },
}

/** Boot the plugin with one opencode route that follows its built-in listing, and collect its warnings. */
async function boot(): Promise<{ ctx: Context; warnings: string[] }> {
  const ctx = new Context()
  const warnings: string[] = []
  ctx.logger.warn = ((message: unknown) => { warnings.push(String(message)) }) as typeof ctx.logger.warn
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, { providers: { opencode: {} } })
  return { ctx, warnings }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('pi-ai plugin served-model listing', () => {
  it('offers a listed model and warns about the entries it skipped', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ object: 'list', data: [UNKNOWN_ENTRY, { id: '' }] })))))
    const { ctx, warnings } = await boot()
    const ids = (await ctx.llm.listModels('opencode')).map(model => model.id)
    expect(ids).toContain('deepseek-v5-preview')
    expect(warnings.filter(line => line.includes('skips entries'))).toEqual([
      'llm-pi-ai: the served-model listing for route "opencode" skips entries: an entry without a model id',
    ])
  })

  it('keeps the installed catalog and warns when the listing cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 503 }))))
    const { ctx, warnings } = await boot()
    const ids = (await ctx.llm.listModels('opencode')).map(model => model.id)
    expect(ids).not.toContain('deepseek-v5-preview')
    expect(ids.length).toBeGreaterThan(0)
    expect(warnings.filter(line => line.includes('served-model listing'))).toEqual([
      'llm-pi-ai: the served-model listing for route "opencode" failed (the listing answered HTTP 503); the installed catalog stays in use',
    ])
  })
})
