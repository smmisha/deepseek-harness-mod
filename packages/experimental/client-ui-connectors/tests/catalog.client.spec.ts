/** Catalog data invariants and credential-template helpers. */
import { expect, it } from 'vitest'
import {
  CATALOG_CATEGORIES, CONNECTOR_CATALOG, CONNECTOR_CATALOG_BY_ID, RECOMMENDED_CONNECTORS, RECOMMENDED_ENTRIES,
  catalogEntry, catalogKey, catalogKeySecret, catalogKeyTemplate, catalogNoneServer, type CatalogEntry,
} from '../src/client/catalog.ts'
import { catalogServerValue } from '../src/client/connectors-card-controller.ts'

it('ports every connector except the mailbox with its sign-in kind', () => {
  expect(CONNECTOR_CATALOG).toHaveLength(38)
  expect(new Set(CONNECTOR_CATALOG.map(entry => entry.id)).size).toBe(38)
  expect(CONNECTOR_CATALOG.some(entry => entry.id === 'mail')).toBe(false)
  expect(new Set(CONNECTOR_CATALOG.map(entry => entry.category))).toEqual(new Set(CATALOG_CATEGORIES))
  expect(CONNECTOR_CATALOG.filter(entry => entry.auth === 'oauth')).toHaveLength(31)
  expect(CONNECTOR_CATALOG.filter(entry => entry.auth === 'none')).toHaveLength(6)
  expect(CONNECTOR_CATALOG.filter(entry => entry.auth === 'key')).toHaveLength(1)
  for (const entry of CONNECTOR_CATALOG) {
    expect(entry.url.startsWith('https://')).toBe(true)
    expect(entry.about.length).toBeGreaterThan(0)
    expect(entry.auth === 'key' ? entry.key !== undefined : true).toBe(true)
  }
  expect(CONNECTOR_CATALOG_BY_ID.get('amap')).toMatchObject({
    auth: 'key',
    key: { location: 'query', name: 'key', helpUrl: 'https://lbs.amap.com/api/mcp-server/create-project-and-key' },
  })
})

it('pins canonical endpoints, manual setup pages, and retained catalog entries', () => {
  expect(CONNECTOR_CATALOG_BY_ID.get('zapier')?.url).toBe('https://mcp.zapier.com/api/v1/connect')
  expect(CONNECTOR_CATALOG_BY_ID.get('cloudflare')?.url).toBe('https://mcp.cloudflare.com/mcp')
  expect(CONNECTOR_CATALOG_BY_ID.get('github')).toMatchObject({
    auth: 'oauth', oauthFlow: 'device', setupUrl: 'https://github.com/settings/developers',
  })
  expect(CONNECTOR_CATALOG_BY_ID.get('github')?.headers).toBeUndefined()
  expect(Object.fromEntries(CONNECTOR_CATALOG.filter(entry => entry.setupUrl !== undefined)
    .map(entry => [entry.id, entry.setupUrl]))).toEqual({
    github: 'https://github.com/settings/developers',
    figma: 'https://www.figma.com/developers/apps',
    asana: 'https://app.asana.com/0/my-apps',
    box: 'https://account.box.com/developers/console',
    hubspot: 'https://app.hubspot.com/developer/console',
    slack: 'https://api.slack.com/apps',
  })
  expect(CONNECTOR_CATALOG_BY_ID.get('context7')).toMatchObject({ auth: 'none' })
  expect(CONNECTOR_CATALOG_BY_ID.get('huggingface')).toMatchObject({ auth: 'none' })
  expect(CONNECTOR_CATALOG_BY_ID.get('square')).toMatchObject({ auth: 'oauth', url: 'https://mcp.squareup.com/mcp' })
})

it('recommends entries that exist and carry the OAuth hint', () => {
  expect(RECOMMENDED_CONNECTORS).toEqual(['github', 'notion', 'linear', 'figma', 'slack'])
  expect(RECOMMENDED_ENTRIES.map(entry => entry.id)).toEqual(RECOMMENDED_CONNECTORS)
  for (const id of RECOMMENDED_CONNECTORS) expect(CONNECTOR_CATALOG_BY_ID.get(id)?.auth).toBe('oauth')
})

it('reads entries and key placements, failing loud for missing ones', () => {
  expect(catalogEntry('amap')).toBe(CONNECTOR_CATALOG_BY_ID.get('amap'))
  expect(() => catalogEntry('missing')).toThrow('connector catalog has no entry "missing"')
  expect(catalogKey(catalogEntry('amap'))).toEqual(CONNECTOR_CATALOG_BY_ID.get('amap')?.key)
  expect(() => catalogKey(catalogEntry('exa'))).toThrow('connector catalog entry "exa" has no key placement')
})

it('builds credential references and templates', () => {
  const amap = CONNECTOR_CATALOG_BY_ID.get('amap')!
  expect(catalogKeySecret('amap')).toBe('CONNECTOR_AMAP_KEY')
  expect(catalogKeyTemplate(amap)).toBe('${credential:CONNECTOR_AMAP_KEY}')
})

const synthetic = (patch: Partial<CatalogEntry>): CatalogEntry => ({
  id: 'synthetic', name: 'Synthetic', category: 'dev', about: 'Fixture', url: 'https://example.test/mcp',
  auth: 'key', key: { location: 'header', name: 'X-API-Key', prefix: 'Bearer ', helpUrl: 'https://example.test/keys' },
  ...patch,
})

it('builds server entries for both key placements and no-sign-in connectors', () => {
  expect(catalogServerValue(synthetic({}), synthetic({}).key!, '${credential:REF}')).toEqual({
    transport: 'streamable-http',
    url: 'https://example.test/mcp',
    headers: { 'X-API-Key': 'Bearer ${credential:REF}' },
  })
  const plainHeader = synthetic({ key: { location: 'header', name: 'X-Key', helpUrl: 'https://example.test/keys' } })
  expect(catalogServerValue(plainHeader, plainHeader.key!, '${credential:REF}')).toEqual({
    transport: 'streamable-http',
    url: 'https://example.test/mcp',
    headers: { 'X-Key': '${credential:REF}' },
  })
  const query = synthetic({
    url: 'https://example.test/mcp?mode=1',
    key: { location: 'query', name: 'api key', helpUrl: 'https://example.test/keys' },
    headers: { 'X-Static': 'one' },
  })
  expect(catalogServerValue(query, query.key!, '${credential:REF}')).toEqual({
    transport: 'streamable-http',
    url: 'https://example.test/mcp?mode=1&api%20key=${credential:REF}',
    headers: { 'X-Static': 'one' },
  })
  expect(catalogNoneServer(synthetic({ auth: 'none', headers: { 'X-Static': 'one' } }))).toEqual({
    transport: 'streamable-http', url: 'https://example.test/mcp', headers: { 'X-Static': 'one' },
  })
  expect(catalogNoneServer(synthetic({ auth: 'none' }))).toEqual({
    transport: 'streamable-http', url: 'https://example.test/mcp',
  })
})
