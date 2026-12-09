import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import * as PiAi from '../src/index.ts'
import { catalogModels } from '../src/catalog.ts'
import { resolveProfiles } from '../src/config.ts'
import { PiAiAdapter } from '../src/adapter.ts'
import { ModelListingCache, readModelListing } from '../src/live-listing.ts'
import type { ModelListingSpec } from '../src/live-listing.ts'
import { memoryAuth } from './auth-double.ts'

/** A listing document with the given entries, shaped like the gateway's `GET /models`. */
function listing(data: unknown[]): { object: 'list'; data: unknown[] } {
  return { object: 'list', data }
}

/** One listed chat model that the installed catalog does not know, overridable per field. */
function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'deepseek-v5-preview',
    object: 'model',
    name: 'DeepSeek V5 Preview',
    recommended_api: 'chat-completions',
    api: { 'chat-completions': { base_url: 'https://gateway.example.test/openai/v1' } },
    modalities: { input: ['text', 'image/png'], output: ['text'] },
    capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
    limit: { context: 500_000, output: 64_000 },
    cost: { text: { input: { price: 0.5, cache: { read: 0.05 } }, output: { price: 2 } } },
    ...overrides,
  }
}

/** The URL a fetch call was made with, whichever shape the caller passed. */
function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const SPEC: ModelListingSpec = { url: 'https://gateway.example.test/models', maxAgeMs: 600_000, timeoutMs: 5_000 }

it('describes a sparse entry with the first endpoint and the id as its name', () => {
  const sparse = entry({
    name: '', recommended_api: undefined, modalities: undefined, capabilities: undefined, cost: undefined,
  })
  const model = readModelListing('opencode', listing([sparse])).models.get('deepseek-v5-preview')
  expect(model).toMatchObject({
    id: 'deepseek-v5-preview', name: 'deepseek-v5-preview', api: 'openai-completions', reasoning: false, input: ['text'],
  })
  expect(model).not.toHaveProperty('thinkingLevelMap')
})

it('skips entries whose endpoint names no base and entries without an id', () => {
  const noEndpoint = readModelListing('opencode', listing([entry({ id: 'no-endpoint', api: undefined, recommended_api: undefined })]))
  expect(noEndpoint.skipped).toEqual(['no-endpoint: names no endpoint'])
  const noBase = readModelListing('opencode', listing([entry({ id: 'no-base', api: { 'chat-completions': {} } })]))
  expect(noBase.skipped).toEqual(['no-base: endpoint "chat-completions" names no base_url'])
  const notRecord = readModelListing('opencode', listing([entry({ id: 'not-record', api: { 'chat-completions': 'nope' } })]))
  expect(notRecord.skipped).toEqual(['not-record: endpoint "chat-completions" names no base_url'])
  const noLimit = readModelListing('opencode', listing([entry({ id: 'no-limit', limit: undefined })]))
  expect(noLimit.skipped).toEqual(['no-limit: limit.context and limit.output must be positive integers'])
  const badModalities = readModelListing('opencode', listing([
    'nope', { id: '' },
  ]))
  expect(badModalities.skipped).toEqual(['an entry without a model id', 'an entry without a model id'])
})

it('treats a non-record capability block and a non-array effort list as unsupported reasoning', () => {
  const digitModel = readModelListing('opencode', listing([entry({ id: '123-model' })])).models.get('123-model')
  expect(digitModel).toMatchObject({ id: '123-model' })
  const scalarReasoning = readModelListing('opencode', listing([
    entry({ id: 'scalar-reasoning', capabilities: { reasoning: true } }),
  ])).models.get('scalar-reasoning')
  expect(scalarReasoning).toMatchObject({ reasoning: false })
  const nonArrayEffort = readModelListing('opencode', listing([
    entry({ id: 'non-array-effort', capabilities: { reasoning: { supported: true, effort: 'high' } } }),
  ])).models.get('non-array-effort')
  expect(nonArrayEffort).toMatchObject({ reasoning: true })
  expect(nonArrayEffort).not.toHaveProperty('thinkingLevelMap')
})
describe('served-model listing reading', () => {
  it('keeps the installed entry of a model the catalog already knows', () => {
    const reading = readModelListing('opencode', listing([{ id: 'deepseek-v4-pro' }]))
    expect(reading.models.get('deepseek-v4-pro')).toBe(catalogModels('opencode').get('deepseek-v4-pro'))
  })

  it('describes an unknown model from the listing itself', () => {
    const model = readModelListing('opencode', listing([entry()])).models.get('deepseek-v5-preview')
    expect(model).toMatchObject({
      id: 'deepseek-v5-preview',
      name: 'DeepSeek V5 Preview',
      provider: 'opencode',
      api: 'openai-completions',
      baseUrl: 'https://gateway.example.test/openai/v1',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: 500_000,
      maxTokens: 64_000,
      cost: { input: 0.5, output: 2, cacheRead: 0.05, cacheWrite: 0 },
      thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
    })
  })

  it('strips the version segment from an Anthropic base the SDK extends with /v1/messages', () => {
    const model = readModelListing('opencode', listing([entry({
      id: 'anthropic-only',
      recommended_api: 'messages',
      api: { messages: { base_url: 'https://gateway.example.test/anthropic/v1' } },
    })])).models.get('anthropic-only')
    expect(model).toMatchObject({ api: 'anthropic-messages', baseUrl: 'https://gateway.example.test/anthropic' })
  })

  it('inherits compatibility switches from the installed model of the same family and endpoint', () => {
    const sibling = [...catalogModels('opencode').values()].find(model => model.api === 'openai-completions' && model.id.startsWith('deepseek'))
    expect(sibling).toBeDefined()
    const model = readModelListing('opencode', listing([entry()])).models.get('deepseek-v5-preview')
    expect(model?.compat).toEqual(sibling?.compat)
  })

  it('omits installed models the listing no longer names', () => {
    const reading = readModelListing('opencode', listing([entry()]))
    expect(reading.models.has('deepseek-v4-flash')).toBe(false)
  })

  it('skips an entry whose endpoint this build does not serve, and says why', () => {
    const reading = readModelListing('opencode', listing([entry({ id: 'bedrock-only', recommended_api: 'bedrock-converse' })]))
    expect(reading.models.has('bedrock-only')).toBe(false)
    expect(reading.skipped).toEqual(['bedrock-only: endpoint "bedrock-converse" is not one this build serves'])
  })

  it('skips an entry without positive limits', () => {
    const reading = readModelListing('opencode', listing([entry({ id: 'no-limits', limit: { context: 1000 } })]))
    expect(reading.models.has('no-limits')).toBe(false)
    expect(reading.skipped).toEqual(['no-limits: limit.context and limit.output must be positive integers'])
  })

  it('skips entries without a model id', () => {
    const reading = readModelListing('opencode', listing([null, {}, { id: '' }]))
    expect(reading.models.size).toBe(0)
    expect(reading.skipped).toEqual(['an entry without a model id', 'an entry without a model id', 'an entry without a model id'])
  })

  it('skips an entry that names no endpoint, no base_url, or no limits object', () => {
    const reading = readModelListing('opencode', listing([
      { id: 'no-endpoint', api: 'none' },
      { id: 'bare-endpoint', api: { 'chat-completions': 'https://gateway.example.test' } },
      entry({ id: 'no-limits', limit: 'none' }),
    ]))
    expect(reading.models.size).toBe(0)
    expect(reading.skipped).toEqual([
      'no-endpoint: names no endpoint',
      'bare-endpoint: endpoint "chat-completions" names no base_url',
      'no-limits: limit.context and limit.output must be positive integers',
    ])
  })

  it('describes a bare entry with defaults for every optional field', () => {
    const model = readModelListing('opencode', listing([{
      id: '42-model',
      name: '',
      api: { 'chat-completions': { base_url: 'https://gateway.example.test/openai/v1' } },
      modalities: 'text',
      capabilities: 'none',
      limit: { context: 8_000, output: 1_000 },
      cost: 'free',
    }])).models.get('42-model')
    expect(model).toMatchObject({
      id: '42-model',
      name: '42-model',
      api: 'openai-completions',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })
    expect(model).not.toHaveProperty('thinkingLevelMap')
  })

  it('reads reasoning without listed efforts and text-only modalities', () => {
    const model = readModelListing('opencode', listing([entry({
      modalities: { input: ['text'] },
      capabilities: { reasoning: { supported: true } },
      cost: { text: { input: { price: 1 } } },
    })])).models.get('deepseek-v5-preview')
    expect(model).toMatchObject({ reasoning: true, input: ['text'], cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } })
    expect(model).not.toHaveProperty('thinkingLevelMap')
  })

  it('rejects a document that is not a model list', () => {
    expect(() => readModelListing('opencode', { data: 'nope' })).toThrow('the listing is not a model list')
  })
})

describe('served-model listing cache', () => {
  it('awaits the first reading, then serves it without another request while fresh', async () => {
    let now = 0
    const requests: { url: string; accept: string | null }[] = []
    const cache = new ModelListingCache({
      fetch: (url, init) => {
        requests.push({ url: urlOf(url), accept: new Headers(init?.headers).get('accept') })
        return Promise.resolve(jsonResponse(listing([entry()])))
      },
      now: () => now,
    })
    expect(cache.version).toBe(0)
    await cache.ensure('opencode', SPEC)
    expect(cache.liveModels('opencode')?.has('deepseek-v5-preview')).toBe(true)
    expect(cache.version).toBe(1)
    await cache.ensure('opencode', SPEC)
    expect(requests).toEqual([{ url: SPEC.url, accept: 'application/json' }])
    now = SPEC.maxAgeMs - 1
    await cache.ensure('opencode', SPEC)
    expect(requests).toHaveLength(1)
  })

  it('serves the last good listing while a stale one refreshes in the background', async () => {
    let now = 0
    let calls = 0
    const cache = new ModelListingCache({
      fetch: () => {
        calls += 1
        return Promise.resolve(jsonResponse(listing([entry({ id: calls === 1 ? 'first-model' : 'second-model' })])))
      },
      now: () => now,
    })
    await cache.ensure('opencode', SPEC)
    now = SPEC.maxAgeMs
    await cache.ensure('opencode', SPEC)
    expect(cache.liveModels('opencode')?.has('first-model')).toBe(true)
    await vi.waitFor(() => { expect(cache.liveModels('opencode')?.has('second-model')).toBe(true) })
    expect(cache.version).toBe(2)
  })

  it('reports a failure, resolves without models, and retries after the failure interval', async () => {
    let now = 0
    const failures: string[] = []
    const replies = [jsonResponse({}, 500), jsonResponse(listing([entry()]))]
    const cache = new ModelListingCache({
      fetch: () => Promise.resolve(replies.shift() ?? jsonResponse(listing([entry()]))),
      now: () => now,
      onFailure: (provider, detail) => { failures.push(`${provider}: ${detail}`) },
    })
    await expect(cache.ensure('opencode', SPEC)).resolves.toBeUndefined()
    expect(cache.liveModels('opencode')).toBeUndefined()
    expect(failures).toEqual(['opencode: the listing answered HTTP 500'])
    now = 30_000
    await cache.ensure('opencode', SPEC)
    expect(cache.liveModels('opencode')).toBeUndefined()
    now = 61_000
    await cache.ensure('opencode', SPEC)
    expect(cache.liveModels('opencode')?.has('deepseek-v5-preview')).toBe(true)
    expect(failures).toHaveLength(1)
  })

  it('keeps the last good listing through a later failure', async () => {
    let now = 0
    const failures: string[] = []
    const replies = [jsonResponse(listing([entry()])), jsonResponse({}, 503)]
    const cache = new ModelListingCache({
      fetch: () => Promise.resolve(replies.shift() ?? jsonResponse({}, 503)),
      now: () => now,
      onFailure: (_provider, detail) => { failures.push(detail) },
    })
    await cache.ensure('opencode', SPEC)
    now = SPEC.maxAgeMs
    await cache.ensure('opencode', SPEC)
    await vi.waitFor(() => { expect(failures).toEqual(['the listing answered HTTP 503']) })
    expect(cache.liveModels('opencode')?.has('deepseek-v5-preview')).toBe(true)
  })

  it('reports skipped entries once and a non-Error failure by its text', async () => {
    let now = 0
    const skipped: string[][] = []
    const failures: string[] = []
    const replies: (Response | string)[] = [jsonResponse(listing([entry(), 'nope'])), 'offline', 'offline']
    const cache = new ModelListingCache({
      fetch: () => {
        const reply = replies.shift()
        if (reply === undefined) return Promise.resolve(jsonResponse(listing([entry()])))
        if (typeof reply !== 'string') return Promise.resolve(reply)
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the cache must classify a non-Error rejection.
        return Promise.reject(reply)
      },
      now: () => now,
      onSkipped: (_provider, notes) => { skipped.push([...notes]) },
      onFailure: (_provider, detail) => { failures.push(detail) },
    })
    await cache.ensure('opencode', SPEC)
    expect(skipped).toEqual([['an entry without a model id']])
    now = SPEC.maxAgeMs
    await cache.ensure('opencode', SPEC)
    await vi.waitFor(() => { expect(failures).toEqual(['offline']) })
    now += 60_001
    await cache.ensure('opencode', SPEC)
    await vi.waitFor(() => { expect(cache.liveModels('opencode')?.has('deepseek-v5-preview')).toBe(true) })
    expect(failures).toEqual(['offline'])
  })

  it('uses the ambient fetch when no transport is injected', async () => {
    const ambient = vi.fn(async () => jsonResponse(listing([entry()])))
    vi.stubGlobal('fetch', ambient)
    try {
      const cache = new ModelListingCache({ now: () => 0 })
      await cache.ensure('opencode', SPEC)
      expect(cache.liveModels('opencode')?.has('deepseek-v5-preview')).toBe(true)
      expect(ambient).toHaveBeenCalledWith(SPEC.url, expect.objectContaining({ headers: { accept: 'application/json' } }))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('treats a listing that names no servable model as a failure', async () => {
    const failures: string[] = []
    const cache = new ModelListingCache({
      fetch: () => Promise.resolve(jsonResponse(listing([entry({ recommended_api: 'bedrock-converse' })]))),
      onFailure: (_provider, detail) => { failures.push(detail) },
    })
    await cache.ensure('opencode', SPEC)
    expect(cache.liveModels('opencode')).toBeUndefined()
    expect(failures).toEqual(['the listing names no model this build can serve'])
  })

  it('reports skipped entries once per distinct set of notes', async () => {
    let now = 0
    const notes: string[][] = []
    const cache = new ModelListingCache({
      fetch: () => Promise.resolve(jsonResponse(listing([entry(), { id: '' }]))),
      now: () => now,
      onSkipped: (_provider, skipped) => { notes.push([...skipped]) },
    })
    await cache.ensure('opencode', SPEC)
    now = SPEC.maxAgeMs
    await cache.ensure('opencode', SPEC)
    await vi.waitFor(() => { expect(cache.version).toBe(2) })
    expect(notes).toEqual([['an entry without a model id']])
  })

  it('reports a repeated failure once, including a rejection that is not an Error', async () => {
    let now = 0
    const failures: string[] = []
    const cache = new ModelListingCache({
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the non-Error rejection is the case under test.
      fetch: () => Promise.reject('gateway down'),
      now: () => now,
      onFailure: (_provider, detail) => { failures.push(detail) },
    })
    await cache.ensure('opencode', SPEC)
    now = 61_000
    await cache.ensure('opencode', SPEC)
    expect(failures).toEqual(['gateway down'])
  })

  it('uses the global fetch and clock when none is given', async () => {
    const fetchStub = vi.fn(() => Promise.resolve(jsonResponse(listing([entry(), { id: '' }]))))
    vi.stubGlobal('fetch', fetchStub)
    try {
      const cache = new ModelListingCache()
      await cache.ensure('opencode', SPEC)
      expect(fetchStub).toHaveBeenCalledOnce()
      expect(cache.liveModels('opencode')?.has('deepseek-v5-preview')).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('mounted plugin listings', () => {
  it('follows the built-in opencode listing and logs skipped entries and a failure', async () => {
    const mounts: Context[] = []
    const mount = async (reply: () => Response): Promise<Context> => {
      vi.stubGlobal('fetch', vi.fn(async () => reply()))
      vi.stubEnv('PI_LISTING_KEY', 'fixture-key')
      const ctx = new Context()
      mounts.push(ctx)
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(PiAi, { providers: { opencode: { apiKeyEnv: 'PI_LISTING_KEY' } } })
      return ctx
    }
    try {
      const skipped = await mount(() => jsonResponse(listing([entry(), 'nope'])))
      const models = await skipped.llm.listModels('opencode')
      expect(models.some(model => model.id === 'deepseek-v5-preview')).toBe(true)
      const failing = await mount(() => new Response('down', { status: 500 }))
      const fallback = await failing.llm.listModels('opencode')
      expect(fallback.some(model => model.id === 'deepseek-v4-pro')).toBe(true)
      expect(fallback.some(model => model.id === 'deepseek-v5-preview')).toBe(false)
    } finally {
      for (const ctx of mounts) await ctx.fiber.dispose()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
    }
  })
})
describe('listing resolution in profiles', () => {
  it('follows the built-in listing of an opencode route on its default endpoint', () => {
    const profile = resolveProfiles({ opencode: {} }).get('opencode')
    expect(profile?.modelListing).toEqual({
      url: 'https://opencode.ai/inference/v1/models',
      maxAgeMs: 600_000,
      timeoutMs: 10_000,
    })
  })

  it('follows no listing when the route is switched off, names its own models, or moves endpoint', () => {
    expect(resolveProfiles({ opencode: { followModelListing: false } }).get('opencode')?.modelListing).toBeUndefined()
    expect(resolveProfiles({ opencode: { models: [{ id: 'deepseek-v4-pro' }] } }).get('opencode')?.modelListing).toBeUndefined()
    expect(resolveProfiles({ opencode: { baseURL: 'https://gateway.example.test/v1' } }).get('opencode')?.modelListing).toBeUndefined()
  })

  it('follows a listing URL the route names, even on a moved endpoint', () => {
    const profile = resolveProfiles({
      opencode: { baseURL: 'https://gateway.example.test/v1', modelListingUrl: 'https://gateway.example.test/v1/models' },
    }).get('opencode')
    expect(profile?.modelListing?.url).toBe('https://gateway.example.test/v1/models')
  })

  it('refuses a listing URL that is not absolute http(s)', () => {
    expect(() => resolveProfiles({ opencode: { modelListingUrl: 'opencode.ai/models' } })).toThrow('absolute http(s) URL')
  })
})

describe('adapter with a served listing', () => {
  it('offers the listed models and describes an unknown one for requests', async () => {
    const cache = new ModelListingCache({
      fetch: () => Promise.resolve(jsonResponse(listing([entry({ id: 'deepseek-v4-pro' }), entry()]))),
      now: () => 0,
    })
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles({ opencode: {} }, 'deferred', provider => cache.liveModels(provider)),
      resolveApiKey: () => Promise.resolve(undefined),
      auth: memoryAuth(),
      modelListings: cache,
    })
    const ids = (await adapter.listModels('opencode')).map(model => model.id)
    expect(ids).toEqual(['deepseek-v4-pro', 'deepseek-v5-preview'])
    const resolved = await adapter.resolveModel('opencode', 'deepseek-v5-preview')
    expect(resolved.context).toEqual({ contextWindow: 500_000 })
  })
})
