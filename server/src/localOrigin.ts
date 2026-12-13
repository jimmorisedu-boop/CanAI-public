const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const VITE_DEV_PORTS = new Set(['5173', '5174'])

/** Validates loopback HTTP origins for mutating requests, including local Vite dev servers. */
export function isAllowedLocalOrigin(
  origin: string,
  serverPort: number,
  allowViteDev: boolean,
): boolean {
  try {
    const parsed = new URL(origin)
    const originHost = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname
    const effectivePort = parsed.port || '80'
    const allowedPort = effectivePort === String(serverPort)
      || (allowViteDev && VITE_DEV_PORTS.has(effectivePort))
    return parsed.protocol === 'http:'
      && LOOPBACK_HOSTS.has(originHost)
      && allowedPort
  } catch {
    return false
  }
}
