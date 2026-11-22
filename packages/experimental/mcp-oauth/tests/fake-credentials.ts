/** In-memory credential provider and manager stub shared by the mcp-oauth Host specs. */
import {
  CredentialProvider, type CredentialInfo, type CredentialKey, type CredentialRecord,
  type CredentialRecordEntry, type CredentialRecordInfo, type CredentialRef, type ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'

/** Credential provider with the two in-memory key spaces the package reads and writes. */
export class FakeCredentials extends CredentialProvider {
  readonly refs = new Map<string, string>()
  readonly records = new Map<string, CredentialRecord>()


  override async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const value = this.refs.get(String(ref))
    return value === undefined ? undefined : { value, source: 'store' }
  }

  override async describe(ref: CredentialRef): Promise<CredentialInfo> {
    const value = this.refs.get(String(ref))
    return {
      configured: value !== undefined,
      writable: true,
      ...value === undefined ? {} : { masked: '••••' },
    }
  }

  override async set(ref: CredentialRef, value: string): Promise<void> {
    this.refs.set(String(ref), value)
    this.notifyUpdated(ref)
  }

  override async unset(ref: CredentialRef): Promise<void> {
    this.refs.delete(String(ref))
    this.notifyUpdated(ref)
  }

  override async readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
    return this.records.get(String(key))
  }

  override async describeRecord(key: CredentialKey): Promise<CredentialRecordInfo> {
    const record = this.records.get(String(key))
    return { configured: record !== undefined, writable: true, ...record === undefined ? {} : { kind: record.kind } }
  }

  override async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return [...this.records.entries()].map(([key, record]) => ({ key: key as CredentialKey, kind: record.kind }))
  }

  override async modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    const next = await mutate(this.records.get(String(key)))
    if (next === undefined) return this.records.get(String(key))
    this.records.set(String(key), next)
    this.notifyRecordUpdated(key)
    return next
  }

  override async deleteRecord(key: CredentialKey): Promise<void> {
    this.records.delete(String(key))
    this.notifyRecordUpdated(key)
  }
}
