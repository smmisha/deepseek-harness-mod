/**
 * Client-safe browser permission vocabulary: site-scoped grants for actions
 * that change a page, upload or download files, or run scripts.
 * @module @deepseek-ai/dsh-browser-use-permissions/types
 */

/** One kind of browser action a grant can allow. */
export type BrowserActionKind = 'page' | 'upload' | 'download' | 'script'

/** One grant kind: a concrete action or `*` for every action. */
export type BrowserGrantKind = BrowserActionKind | '*'

/** One stored grant as the card displays it. */
export interface BrowserGrantView {
  /** Grant identity. */
  readonly id: string
  /** `*`, a hostname, or `*.hostname`. */
  readonly site: string
  /** Actions the grant allows. */
  readonly kinds: readonly BrowserGrantKind[]
  /** Expiry in epoch milliseconds; absent means forever. */
  readonly until?: number | undefined
  /** When the grant was stored, in epoch milliseconds. */
  readonly createdAt: number
}

/** One grant request from the card. */
export interface BrowserGrantRequest {
  /** `*`, a hostname, or `*.hostname`. */
  readonly site: string
  /** Actions to allow; at least one. */
  readonly kinds: readonly BrowserGrantKind[]
  /** Expiry in epoch milliseconds; absent means forever. */
  readonly until?: number | undefined
}

/** Outcome of one grant request. */
export type BrowserGrantOutcome =
  | { readonly ok: true; readonly grant: BrowserGrantView }
  | { readonly ok: false; readonly message: string }
