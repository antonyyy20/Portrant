/** Logger ligero para canales y tools (JSON en consola). */

export function log(
  level: 'info' | 'warn' | 'error',
  event: string,
  meta?: Record<string, unknown>,
): void {
  const line = JSON.stringify(meta ? { level, event, ...meta } : { level, event })
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}
