/**
 * `base64url` without padding, built from plain `base64` because some Node-compatible
 * runtimes (the packed preview Worker among them) do not know the `base64url` encoding.
 * @param value - bytes to encode.
 * @returns the URL-safe encoding without `=` padding.
 */
export function base64url(value: Uint8Array): string {
  return Buffer.from(value).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
