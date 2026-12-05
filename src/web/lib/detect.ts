/**
 * Heuristics for pasted subscription payloads. This only *guides* the user —
 * the server re-parses everything and remains the source of truth.
 */
export type PasteKind = 'empty' | 'clash' | 'base64' | 'uri-list' | 'unknown';

export interface PasteDetection {
  kind: PasteKind;
  label: string;
  hint: string;
  tone: 'muted' | 'ok' | 'warn';
}

const URI_PATTERN = /\b(?:ss|ssr|vmess|vless|trojan|hysteria2?|tuic):\/\//i;
const URI_PATTERN_GLOBAL = /\b(?:ss|ssr|vmess|vless|trojan|hysteria2?|tuic):\/\//gi;
const CLASH_PATTERN = /^\s*(?:proxies|proxy-groups|proxy-providers|mixed-port|port|socks-port|rules|dns)\s*:/m;

export function detectSubscriptionContent(raw: string): PasteDetection {
  const text = raw.trim();
  if (!text) {
    return {
      kind: 'empty',
      label: '等待粘贴',
      hint: '支持 Clash / mihomo YAML，也支持机场分享链接（base64 或明文节点链接列表）',
      tone: 'muted',
    };
  }

  if (CLASH_PATTERN.test(text)) {
    return {
      kind: 'clash',
      label: '识别为 Clash / mihomo 配置',
      hint: '只会提取节点与 hosts 改写，机场自带的规则与分组会被丢弃',
      tone: 'ok',
    };
  }

  const links = text.match(URI_PATTERN_GLOBAL);
  if (links && links.length > 0) {
    return {
      kind: 'uri-list',
      label: `识别为节点链接列表（${links.length} 条）`,
      hint: '将按分享链接协议逐条解析，无法识别的协议会被跳过并计数',
      tone: 'ok',
    };
  }

  const decoded = tryDecodeBase64(text);
  if (decoded) {
    if (CLASH_PATTERN.test(decoded)) {
      return {
        kind: 'base64',
        label: '识别为 Base64 编码的 Clash 配置',
        hint: '解码后按 Clash YAML 解析节点',
        tone: 'ok',
      };
    }
    if (URI_PATTERN.test(decoded)) {
      return {
        kind: 'base64',
        label: '识别为 Base64 分享链接',
        hint: '解码后会得到节点链接列表',
        tone: 'ok',
      };
    }
  }

  return {
    kind: 'unknown',
    label: '无法自动识别格式',
    hint: '仍可提交：服务端会依次尝试 Clash YAML / base64 / 节点链接列表',
    tone: 'warn',
  };
}

/** looksLikeUrl: cheap http(s) URL sanity check for the URL input. */
export function looksLikeUrl(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value.trim());
}

function tryDecodeBase64(text: string): string | undefined {
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 16 || !/^[A-Za-z0-9+/=_-]+$/.test(compact)) return undefined;
  try {
    const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const decoded = new TextDecoder().decode(bytes);
    if (decoded.includes('\u0000')) return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}
