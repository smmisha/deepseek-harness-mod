/**
 * Types shared across the Host/Client boundary: the Settings-section rules the
 * Host serves over the Remote. Types only — no runtime code.
 *
 * @module @deepseek-ai/dsh-client-ui-plugin-manager/types
 */

/** One bundle whose configuration also opens from Settings. */
export interface SettingsSection {
  /** npm package name of the bundle. */
  package: string
  /** Settings navigation label and section title. */
  label: string
}
