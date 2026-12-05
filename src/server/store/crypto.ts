/**
 * AES-256-GCM encryption for subscription sources. The key is derived from
 * `APP_SECRET` with scrypt; plaintext URLs never touch disk or logs.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

const VERSION = 'v1';
const IV_BYTES = 12;
const ALGORITHM = 'aes-256-gcm';

export class SourceCipher {
  private readonly key: Buffer;

  constructor(secret: string) {
    this.key = scryptSync(secret, 'slc:source-enc:v1', 32);
  }

  /** Encrypt to `v1.<iv>.<tag>.<ciphertext>` (all base64). */
  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(
      '.',
    );
  }

  /** Decrypt a value produced by {@link encrypt}; throws on tampering. */
  decrypt(payload: string): string {
    const parts = payload.split('.');
    if (parts.length !== 4) throw new Error('source_decrypt_failed: 格式无效');
    const [version, ivPart, tagPart, dataPart] = parts;
    if (version !== VERSION || !ivPart || !tagPart || !dataPart) {
      throw new Error('source_decrypt_failed: 版本不支持');
    }
    const iv = Buffer.from(ivPart, 'base64');
    const tag = Buffer.from(tagPart, 'base64');
    const data = Buffer.from(dataPart, 'base64');
    if (iv.length !== IV_BYTES || tag.length !== 16) {
      throw new Error('source_decrypt_failed: 数据损坏');
    }
    try {
      const decipher = createDecipheriv(ALGORITHM, this.key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('source_decrypt_failed: 解密失败（APP_SECRET 是否变更？）');
    }
  }
}
