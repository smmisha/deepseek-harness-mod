/** File extensions that mark a file as a script or executable an agent could run. */
const SCRIPT_EXTENSIONS = new Set([
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd', 'py', 'rb', 'pl', 'php', 'js', 'mjs', 'cjs', 'ts', 'lua', 'exe',
  'com', 'jar',
])

/**
 * Whether a file is a script an agent could run, from its path inside a skill or repository.
 * @param path - relative path with `/` separators.
 * @returns true for a file under a `scripts` or `bin` folder, or with an interpreter/executable extension.
 */
export function isScriptPath(path: string): boolean {
  const segments = path.split('/')
  if (segments.slice(0, -1).some(segment => segment === 'scripts' || segment === 'bin')) return true
  const dot = path.lastIndexOf('.')
  return dot >= 0 && SCRIPT_EXTENSIONS.has(path.slice(dot + 1).toLowerCase())
}
