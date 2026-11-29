/** Durable OAuth grant storage over the credential record seam. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { grantKey, OAuthGrantStore, parseGrant } from '../src/grants.ts'
import type { McpOAuthGrant } from '../src/types.ts'
import { FakeCredentials } from './fake-credentials.ts'

const grant: McpOAuthGrant = {
  serverUrl: 'https://mcp.example.test/mcp',
  authorizationServerUrl: 'https://as.example.test',
  tokenEndpoint: 'https://as.example.test/token',
  resource: 'https://mcp.example.test/mcp',
  scope: 'mcp read',
  clientId: 'client-1',
  clientSecret: 'secret-1',
  tokenEndpointAuthMethod: 'client_secret_basic',
  redirectUri: 'http://127.0.0.1:1234/callback',
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  expiresAt: 1_700_000_000_000,
  name: 'Example',
  connectedAt: 1_699_999_000_000,
}

/** Boot a credential provider in a fresh Cordis context. */
function boot() {
  const ctx = new Context()
  const credentials = new FakeCredentials(ctx)
  return { ctx, credentials, store: new OAuthGrantStore(credentials) }
}

it('addresses every grant under the mcp-oauth scope', () => {
  expect(grantKey('github')).toBe('mcp-oauth/github')
})

it('stores, reads, and deletes one grant', async () => {
  const { ctx, credentials, store } = boot()
  expect(await store.read('github')).toBeUndefined()
  await store.write('github', grant)
  expect(await store.read('github')).toEqual(grant)
  expect(credentials.records.get('mcp-oauth/github')).toEqual({ kind: 'grant', payload: grant })
  await store.delete('github')
  expect(await store.read('github')).toBeUndefined()
  expect(ctx).toBeDefined()
})

it('reads a foreign record kind as absent and rejects malformed payloads', async () => {
  const { credentials, store } = boot()
  credentials.records.set('mcp-oauth/github', { kind: 'api-key', key: 'not-a-grant' })
  expect(await store.read('github')).toBeUndefined()
  expect(parseGrant({ serverUrl: 'https://x' })).toBeUndefined()
  expect(parseGrant('not an object')).toBeUndefined()
  expect(parseGrant({ ...grant, connectedAt: 'yesterday' })).toBeUndefined()
  expect(parseGrant({ ...grant, tokenEndpointAuthMethod: 'private_key_jwt' })).toBeUndefined()
  expect(parseGrant(grant)).toEqual(grant)
})

it('keeps legacy grants readable when they carry no token authentication method', async () => {
  const legacy: Partial<McpOAuthGrant> = { ...grant }
  Reflect.deleteProperty(legacy, 'tokenEndpointAuthMethod')
  expect(parseGrant(legacy)).toEqual(legacy)
  const { store } = boot()
  await store.write('github', legacy as McpOAuthGrant)
  expect(await store.read('github')).toEqual(legacy)
})

it('rewrites one grant under the exclusive record write and honors a declined update', async () => {
  const { credentials, store } = boot()
  await store.write('github', grant)
  const updated = await store.update('github', current => (current === undefined ? undefined : { ...current, accessToken: 'access-2' }))
  expect(updated).toEqual({ ...grant, accessToken: 'access-2' })
  expect(await store.read('github')).toMatchObject({ accessToken: 'access-2' })
  expect(await store.update('github', () => undefined)).toBeUndefined()
  expect(await store.read('github')).toMatchObject({ accessToken: 'access-2' })
  credentials.records.set('mcp-oauth/github', { kind: 'api-key' })
  expect(await store.update('github', current => (current === undefined ? grant : undefined))).toEqual(grant)
})
