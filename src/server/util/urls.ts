/**
 * URL masking helpers — no subscription token or provider URL may ever leave the
 * server through logs, API responses or error details.
 */

/** Turn any URL into a display hint: `https://host/***`. Non-http(s) input becomes `***`. */
export function maskUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '***';
    const authority = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return `${parsed.protocol}//${authority}/***`;
  } catch {
    return '***';
  }
}

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

/** Mask every URL embedded in a free-form string (log lines, error messages). */
export function redactText(text: string): string {
  return text.replace(URL_PATTERN, (match) => maskUrl(match));
}

/** Mask the secret path segment of public endpoint paths (`/sub/<token>`). */
export function redactPath(path: string): string {
  return path.replace(/^\/(sub|p|r)\/[^/]+/, (_m, segment: string) => `/${segment}/***`);
}

/**
 * Mask a `Referer` header before it is stored (「获取记录」).
 *
 * 浏览器从别的页面点开订阅链接时，Referer 里可能正好带着一份订阅地址；原样存进
 * `fetch-log.json` 就等于在数据文件里多放一份凭据。所以只保留 origin + 路径，去掉
 * 查询串与片段，并把 `/sub|/p|/r/<token>` 这段替换成 `***`。
 */
export function maskReferer(raw: string | undefined, maxLength = 200): string | undefined {
  const text = (raw ?? '').trim();
  if (text === '') return undefined;
  let masked: string;
  try {
    const parsed = new URL(text);
    masked = `${parsed.origin}${redactPath(parsed.pathname)}`;
  } catch {
    // 不是合法 URL（少数客户端会填纯路径）—— 至少把公开端点的 token 段掩掉。
    masked = redactPath(text);
  }
  return masked.slice(0, maxLength);
}

/** Build a safe `Content-Disposition` filename pair (ascii fallback + RFC 5987). */
export function sanitizeFilename(
  name: string,
  fallback = 'subscription',
): { ascii: string; utf8: string } {
  const cleaned = name.trim().replace(/[\s/\\]+/g, '-');
  const ascii = cleaned.replace(/[^A-Za-z0-9._-]+/g, '').replace(/^[-.]+|-+$/g, '');
  return {
    ascii: ascii.length > 0 ? ascii : fallback,
    utf8: cleaned.length > 0 ? cleaned : fallback,
  };
}

/**
 * Absolute base URL derived from request headers when `PUBLIC_BASE_URL` is unset.
 *
 * 只有 `trustProxy` 为真（部署在反向代理后面）才采信 `x-forwarded-proto` /
 * `x-forwarded-host`；否则转发头可被任意请求伪造，会把生成的订阅链接
 * 指向攻击者的主机。生产部署应当固定 `PUBLIC_BASE_URL`，这条只是兜底。
 */
export function deriveBaseUrl(
  headers: Headers,
  fallbackPort: number,
  options: { trustProxy?: boolean } = {},
): string {
  const trustProxy = options.trustProxy ?? false;
  const forwardedProto = trustProxy
    ? headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
    : undefined;
  const proto = forwardedProto === 'https' ? 'https' : 'http';
  const forwardedHost = trustProxy
    ? headers.get('x-forwarded-host')?.split(',')[0]?.trim()
    : undefined;
  const host = forwardedHost ?? headers.get('host') ?? `127.0.0.1:${fallbackPort}`;
  return `${proto}://${host}`;
}
