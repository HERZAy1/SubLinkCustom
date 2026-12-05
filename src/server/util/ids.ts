/**
 * Identifier and secret generators. 256-bit tokens are the only credential on the
 * public subscription endpoints, so they come from `crypto.randomBytes`.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

export function newSubscriptionId(): string {
  return newId('sub');
}

export function newProfileId(): string {
  return newId('prf');
}

/** 「获取记录」里一条拉取记录的 id。 */
export function newFetchId(): string {
  return newId('fetch');
}

/** 「登录记录」里一条登录记录的 id。 */
export function newLoginHitId(): string {
  return newId('login');
}

/** 32 random bytes, base64url — 256 bits of entropy, URL safe. */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** Short stable hash used for slugs / ETags. */
export function shortHash(input: string, length = 8): string {
  return createHash('sha256').update(input).digest('hex').slice(0, length);
}
