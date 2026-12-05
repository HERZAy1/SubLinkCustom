/**
 * 从 User-Agent / Accept 猜「是谁拉走了订阅」。纯函数、不依赖请求上下文：
 * 「获取记录」把它写进每条记录与访客聚合，方便一眼看出拉取方是真客户端还是浏览器。
 */

export interface ClientInfoInput {
  ua?: string;
  accept?: string;
}

export interface ClientInfo {
  /** 展示用客户端名；认不出来时是「未知客户端」。 */
  client: string;
  /** Accept 含 `text/html` 或 UA 含 Mozilla —— 很可能链接被人用浏览器打开了。 */
  browser: boolean;
}

/**
 * 识别顺序即优先级：先认「包装过的 mihomo」（Clash Verge / FlClash 等 GUI 的 UA 里也带
 * clash），再认各家客户端，最后才是脚本/库与浏览器。全部大小写不敏感。
 */
const CLIENT_PATTERNS: readonly { pattern: RegExp; client: string }[] = [
  { pattern: /mihomo|clash[.\s_-]?meta|clashmeta/i, client: 'mihomo' },
  { pattern: /clash[.\s_-]?verge|verge[.\s_-]?rev/i, client: 'Clash Verge' },
  { pattern: /flclash/i, client: 'FlClash' },
  { pattern: /clashx/i, client: 'ClashX' },
  { pattern: /clash/i, client: 'Clash' },
  { pattern: /stash/i, client: 'Stash' },
  { pattern: /shadowrocket/i, client: 'Shadowrocket' },
  { pattern: /quantumult/i, client: 'Quantumult' },
  { pattern: /\bloon\b/i, client: 'Loon' },
  { pattern: /\bsurge\b/i, client: 'Surge' },
  { pattern: /sing[.\s_-]?box/i, client: 'sing-box' },
  { pattern: /v2rayn|v2ray[.\s_-]?ng/i, client: 'v2rayN' },
  { pattern: /nekobox|nekoray/i, client: 'NekoBox' },
  { pattern: /\bhapp\b/i, client: 'Happ' },
  { pattern: /python-requests|python-urllib|aiohttp/i, client: '脚本/库' },
  { pattern: /go-http-client/i, client: '脚本/库' },
  { pattern: /okhttp/i, client: '脚本/库' },
  { pattern: /\bcurl\b/i, client: '脚本/库' },
  { pattern: /\bwget\b/i, client: '脚本/库' },
  // 浏览器兜底放在最后：Chrome 的 UA 里也带 Safari，Edge 的 UA 里也带 Chrome。
  { pattern: /edg\//i, client: '浏览器' },
  { pattern: /firefox\//i, client: '浏览器' },
  { pattern: /chrome\//i, client: '浏览器' },
  { pattern: /safari\//i, client: '浏览器' },
  { pattern: /mozilla/i, client: '浏览器' },
];

const UNKNOWN_CLIENT = '未知客户端';

/** `describeClient`：UA → 客户端名 + 是否像浏览器打开。 */
export function describeClient(input: ClientInfoInput): ClientInfo {
  const ua = input.ua ?? '';
  const accept = input.accept ?? '';
  const browser = /text\/html/i.test(accept) || /mozilla/i.test(ua);
  const matched = CLIENT_PATTERNS.find((entry) => entry.pattern.test(ua));
  return { client: matched?.client ?? UNKNOWN_CLIENT, browser };
}

/**
 * 请求头的落盘形态：去掉控制字符（防止日志/JSON 注入）、压成单行并截断。
 * 空串视为「没带这个头」。
 */
export function headerText(value: string | undefined, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
  return cleaned.length > 0 ? cleaned : undefined;
}

/* -------------------------------------------------------------------------- */
/* 系统识别（「登录记录」的「客户端 · 系统」列）                                  */
/* -------------------------------------------------------------------------- */

export interface PlatformInput {
  ua?: string;
  /** `sec-ch-ua-platform`：Chromium 会发，形如 `"Windows"`（带引号）。 */
  secChUaPlatform?: string;
}

/**
 * `sec-ch-ua-platform` 的值是「系统家族」，不带版本。映射成与 UA 解析一致的展示名，
 * 免得同一个系统在表里出现两种写法（`Windows` 与 `Windows 10/11`）。
 */
const CLIENT_HINT_PLATFORMS: Record<string, string> = {
  windows: 'Windows 10/11',
  macos: 'macOS',
  'chrome os': 'ChromeOS',
  chromeos: 'ChromeOS',
  android: 'Android',
  linux: 'Linux',
  ios: 'iOS',
};

/** 从 UA 里能认出来的系统；认不出就返回 undefined（不瞎猜）。 */
function platformFromUa(ua: string): string | undefined {
  // Windows 11 的 UA 仍然是 NT 10.0：两者无法从 UA 区分，只能写在一起。
  if (/Windows NT 10\.0/i.test(ua)) return 'Windows 10/11';
  // Android 必须排在 Linux 之前：Android 的 UA 里也带 "Linux"。
  const android = /Android[ /]([\d.]+)/i.exec(ua);
  if (android) return `Android ${android[1]!.split('.')[0]!}`;
  // iPhone / iPad 的 UA 也带 "like Mac OS X"，所以 iOS 必须先判断。
  const ios = /(?:iPhone|iPad|iPod).*?OS (\d+)[._]/i.exec(ua);
  if (ios) return `iOS ${ios[1]!}`;
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Mac OS X/i.test(ua)) return 'macOS';
  if (/\bLinux\b/i.test(ua)) return 'Linux';
  return undefined;
}

/**
 * `describePlatform`：请求头 → 系统名（`Windows 10/11` / `macOS` / `Android 14` / `iOS 17` …）。
 *
 * 优先 `sec-ch-ua-platform`（Chromium 的准确自述），否则退回 UA 解析；两者都没有就
 * 返回 `undefined` —— 宁可留空，也不要按 Accept-Language 之类的东西瞎猜。
 */
export function describePlatform(input: PlatformInput): string | undefined {
  const hint = input.secChUaPlatform?.replace(/"/g, '').trim().toLowerCase();
  if (hint) {
    const known = CLIENT_HINT_PLATFORMS[hint];
    if (known !== undefined) return known;
  }
  const ua = input.ua ?? '';
  return ua === '' ? undefined : platformFromUa(ua);
}
