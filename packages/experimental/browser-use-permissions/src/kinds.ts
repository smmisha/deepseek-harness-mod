/** Runtime vocabulary shared by the permission store and the browser action guard. */
import type { BrowserActionKind, BrowserGrantKind } from './types.ts'

/** Every concrete action kind, in card display order. */
export const BROWSER_ACTION_KINDS: readonly BrowserActionKind[] = ['page', 'upload', 'download', 'script']

/** Every grant kind, including the `*` wildcard. */
export const BROWSER_GRANT_KINDS: readonly BrowserGrantKind[] = [...BROWSER_ACTION_KINDS, '*']
