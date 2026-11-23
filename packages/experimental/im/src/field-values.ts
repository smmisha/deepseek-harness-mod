/**
 * Small credential helpers shared by the platform adapters: required-field
 * extraction and diagnostic text for thrown values.
 * @module @deepseek-ai/dsh-im/field-values
 */

/**
 * Read one required connection field.
 * @param fields - submitted connection fields.
 * @param key - field key.
 * @param label - field name used in the failure text.
 * @returns the trimmed field value.
 */
export function requiredField(fields: Readonly<Record<string, string>>, key: string, label: string): string {
  const value = (fields[key] ?? '').trim()
  if (value === '') throw new Error(`Paste the ${label} first`)
  return value
}

/**
 * Read the failure text of one thrown value.
 * @param error - the thrown value.
 * @returns its message, or the value as text.
 */
export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
