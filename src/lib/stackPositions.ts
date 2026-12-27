/**
 * Reversible obfuscation for the stacked gallery's remembered positions.
 *
 * The map holds folder paths and where the reader was in them; keeping it as plain JSON in
 * settings.json would expose that history to anyone opening the settings file. The backend
 * stores the result as an opaque string, and this module is the only place that knows how to
 * read it back. It is obfuscation rather than secret-keeping: no password is asked for on
 * startup, so the key is part of the app.
 */

export interface StackPosition {
  index: number
  offset: number
}

const PREFIX = 'gsp1:'
const KEY = 'wrolp-gallery-stack-v1'
const MAX_ENTRIES = 200

/** XOR is its own inverse, so one transform serves both directions. */
function mix(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length)
  for (let i = 0; i < bytes.length; i += 1) {
    out[i] = bytes[i] ^ KEY.charCodeAt(i % KEY.length) ^ (i & 0xff)
  }
  return out
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

/** Obfuscate a folder→position map into one string safe to put in settings.json. */
export function encodeStackPositions(
  positions: Record<string, StackPosition>
): string {
  const entries = Object.entries(positions).slice(0, MAX_ENTRIES)
  const plain = new TextEncoder().encode(JSON.stringify(Object.fromEntries(entries)))
  return PREFIX + toBase64(mix(plain))
}

/** Recover the map from settings.json; an absent or damaged blob reads as empty. */
export function decodeStackPositions(blob: string): Record<string, StackPosition> {
  if (!blob.startsWith(PREFIX)) return {}
  try {
    const plain = mix(fromBase64(blob.slice(PREFIX.length)))
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plain))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, StackPosition> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue
      const entry = value as Record<string, unknown>
      if (
        typeof entry.index !== 'number' ||
        !Number.isFinite(entry.index) ||
        entry.index < 0 ||
        typeof entry.offset !== 'number' ||
        !Number.isFinite(entry.offset) ||
        entry.offset < 0
      ) {
        continue
      }
      out[key] = { index: Math.round(entry.index), offset: entry.offset }
    }
    return out
  } catch {
    return {}
  }
}
