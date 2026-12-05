/**
 * Tolerant base64 helpers: airports emit padded/unpadded, whitespace-wrapped,
 * URL-safe and plain variants of the same payload.
 */

const BASE64_CHARS = /^[A-Za-z0-9+/]+={0,2}$/;

/** Decode base64 leniently. Returns `undefined` when the input is not valid UTF-8 base64. */
export function decodeLooseBase64(input: string): string | undefined {
  const compact = input.replace(/\s+/g, '');
  if (compact.length < 8) return undefined;
  const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
  const remainder = normalized.length % 4;
  const padded = remainder === 0 ? normalized : normalized + '='.repeat(4 - remainder);
  if (!BASE64_CHARS.test(padded)) return undefined;
  const buffer = Buffer.from(padded, 'base64');
  if (buffer.length === 0) return undefined;
  const text = buffer.toString('utf8');
  // A replacement character means the bytes were not UTF-8 text (e.g. an .mrs blob).
  return text.includes('\uFFFD') ? undefined : text;
}

export function encodeBase64Utf8(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

export function base64ToBytes(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

/** Decode a base64url segment that is allowed to omit padding (ssr params). */
export function decodeBase64UrlSegment(segment: string): string {
  const compact = segment.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const remainder = compact.length % 4;
  const padded = remainder === 0 ? compact : compact + '='.repeat(4 - remainder);
  const buffer = Buffer.from(padded, 'base64');
  const text = buffer.toString('utf8');
  return text.includes('\uFFFD') ? '' : text;
}
