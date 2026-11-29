/**
 * Durable OAuth grants over the credentials record seam. A grant is one
 * `grant` record whose payload only this package interprets: tokens plus the
 * discovery facts a later refresh needs.
 * @module @deepseek-ai/dsh-mcp-oauth/grants
 */

import type { CredentialKey, CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import z from 'zod'
import type { McpOAuthGrant } from './types.ts'

/** Registered scope segment owning every OAuth grant record. */
export const OAUTH_GRANT_SCOPE = 'mcp-oauth'

const grantSchema = z.object({
  serverUrl: z.string(),
  authorizationServerUrl: z.string(),
  tokenEndpoint: z.string(),
  resource: z.string(),
  scope: z.string().optional(),
  clientId: z.string(),
  clientSecret: z.string().optional(),
  tokenEndpointAuthMethod: z.enum(['none', 'client_secret_post', 'client_secret_basic']).optional(),
  redirectUri: z.string(),
  accessToken: z.string(),
  refreshToken: z.string().optional(),
  expiresAt: z.number().optional(),
  name: z.string(),
  connectedAt: z.number(),
}) satisfies z.ZodType<McpOAuthGrant>

/**
 * Address one connector's grant record.
 * @param id - connector id, already valid as a credential key segment.
 * @returns the credential record key.
 */
export function grantKey(id: string): CredentialKey {
  return credentialKey(OAUTH_GRANT_SCOPE, id)
}

/**
 * Narrow one persisted payload to a grant. A record whose payload no longer
 * matches is treated as absent rather than trusted.
 * @param value - stored record payload.
 * @returns the grant, or undefined for foreign or malformed data.
 */
export function parseGrant(value: unknown): McpOAuthGrant | undefined {
  const parsed = grantSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** Reads, rewrites, and removes the grant record of one connector. */
export class OAuthGrantStore {
  /**
   * @param credentials - credential provider owning the record.
   */
  constructor(private readonly credentials: CredentialProvider) {}

  /**
   * Read one connector's stored grant.
   * @param id - connector id.
   * @returns the grant, or undefined when none is stored or the payload is foreign.
   */
  async read(id: string): Promise<McpOAuthGrant | undefined> {
    const record = await this.credentials.readRecord(grantKey(id))
    return record?.kind === 'grant' ? parseGrant(record.payload) : undefined
  }

  /**
   * Replace one connector's grant.
   * @param id - connector id.
   * @param grant - grant to store.
   */
  async write(id: string, grant: McpOAuthGrant): Promise<void> {
    await this.credentials.modifyRecord(grantKey(id), () => Promise.resolve({ kind: 'grant', payload: grant }))
  }

  /**
   * Rewrite one grant under the record's exclusive write lock.
   * @param id - connector id.
   * @param update - receives the current grant; returning undefined leaves it untouched.
   * @returns the stored next grant, or undefined when the update declined.
   */
  async update(id: string, update: (current: McpOAuthGrant | undefined) => McpOAuthGrant | undefined): Promise<McpOAuthGrant | undefined> {
    let next: McpOAuthGrant | undefined
    await this.credentials.modifyRecord(grantKey(id), (current) => {
      next = update(current?.kind === 'grant' ? parseGrant(current.payload) : undefined)
      return Promise.resolve(next === undefined ? undefined : { kind: 'grant', payload: next })
    })
    return next
  }

  /**
   * Remove one connector's grant.
   * @param id - connector id.
   */
  async delete(id: string): Promise<void> {
    await this.credentials.deleteRecord(grantKey(id))
  }
}
