/**
 * UA 识别：「获取记录」靠它把拉取方标成 mihomo / Clash Verge / 浏览器 / 脚本，
 * 并判断这次拉取像不像「链接被浏览器打开」。
 */
import { describe, expect, it } from 'vitest';
import { describeClient, describePlatform, headerText } from '../../src/server/util/client-info';

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

describe('describeClient — 客户端名', () => {
  const cases: readonly [string, string][] = [
    ['clash.meta/v1.19.0', 'mihomo'],
    ['mihomo/1.19.0', 'mihomo'],
    ['Clash.Meta 1.18', 'mihomo'],
    ['Clash Verge/2.0.0', 'Clash Verge'],
    ['clash-verge/v1.7.7', 'Clash Verge'],
    ['FlClash/0.8.60', 'FlClash'],
    ['ClashX/1.0.7', 'ClashX'],
    ['Clash for Windows/0.20.39', 'Clash'],
    ['Stash/2.5.0', 'Stash'],
    ['Shadowrocket/2.2.9', 'Shadowrocket'],
    ['Quantumult%20X/1.0', 'Quantumult'],
    ['Loon/2.1.0', 'Loon'],
    ['Surge/5.0', 'Surge'],
    ['sing-box 1.10.0', 'sing-box'],
    ['v2rayN/6.31', 'v2rayN'],
    ['v2rayNG/1.9.0', 'v2rayN'],
    ['NekoBox/1.3.6', 'NekoBox'],
    ['Happ/2.26.0', 'Happ'],
    ['curl/8.4.0', '脚本/库'],
    ['Wget/1.21.3', '脚本/库'],
    ['python-requests/2.31.0', '脚本/库'],
    ['Go-http-client/2.0', '脚本/库'],
    ['okhttp/4.12.0', '脚本/库'],
    [CHROME_UA, '浏览器'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', '浏览器'],
  ];

  for (const [ua, expected] of cases) {
    it(`maps ${ua} to ${expected}`, () => {
      expect(describeClient({ ua }).client).toBe(expected);
    });
  }

  it('falls back to 未知客户端', () => {
    expect(describeClient({}).client).toBe('未知客户端');
    expect(describeClient({ ua: 'Aiko/1.0' }).client).toBe('未知客户端');
    expect(describeClient({ ua: '   ' }).client).toBe('未知客户端');
  });
});

describe('describeClient — 浏览器判据', () => {
  it('flags a browser Accept even without a browser UA', () => {
    const info = describeClient({ ua: 'curl/8.4.0', accept: 'text/html,application/xhtml+xml' });
    expect(info.browser).toBe(true);
    // 客户端名仍然按 UA 走：分享出去的链接被 curl 拉走也一样可疑。
    expect(info.client).toBe('脚本/库');
  });

  it('flags Mozilla in the UA even when Accept is not html', () => {
    expect(describeClient({ ua: CHROME_UA, accept: '*/*' }).browser).toBe(true);
  });

  it('keeps real clients out of the browser bucket', () => {
    expect(
      describeClient({ ua: 'clash.meta/v1.19.0', accept: 'application/octet-stream, */*' }).browser,
    ).toBe(false);
    expect(describeClient({ ua: 'mihomo/1.19.0' }).browser).toBe(false);
  });
});

describe('headerText — 请求头落盘形态', () => {
  it('truncates and flattens control characters', () => {
    expect(headerText(`${'a'.repeat(10)}\n\tb`, 200)).toBe(`${'a'.repeat(10)} b`);
    expect(headerText('\u0000\u0007evil', 20)).toBe('evil');
  });

  it('truncates to the given length', () => {
    expect(headerText('x'.repeat(50), 10)).toBe('x'.repeat(10));
  });

  it('treats an empty or missing header as absent', () => {
    expect(headerText(undefined, 20)).toBeUndefined();
    expect(headerText('', 20)).toBeUndefined();
    expect(headerText('   ', 20)).toBeUndefined();
  });
});

describe('describePlatform — 系统识别', () => {
  const MAC_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const ANDROID_UA =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const IPHONE_UA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1';
  const LINUX_UA =
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  const cases: readonly [string, string, string][] = [
    ['Windows', CHROME_UA, 'Windows 10/11'],
    ['macOS', MAC_UA, 'macOS'],
    ['Android', ANDROID_UA, 'Android 14'],
    ['iOS', IPHONE_UA, 'iOS 17'],
    ['Linux（非 Android）', LINUX_UA, 'Linux'],
    ['iPad', 'Mozilla/5.0 (iPad; CPU OS 16_4 like Mac OS X) AppleWebKit/605.1.15', 'iOS 16'],
  ];

  for (const [label, ua, expected] of cases) {
    it(`maps ${label} UA to ${expected}`, () => {
      expect(describePlatform({ ua })).toBe(expected);
    });
  }

  it('prefers sec-ch-ua-platform over the UA', () => {
    // 客户端提示是 Chromium 的准确自述：即使 UA 被压缩成 Windows，也以它为准。
    expect(describePlatform({ ua: CHROME_UA, secChUaPlatform: '"macOS"' })).toBe('macOS');
    expect(describePlatform({ ua: MAC_UA, secChUaPlatform: '"Windows"' })).toBe('Windows 10/11');
    expect(describePlatform({ ua: LINUX_UA, secChUaPlatform: '"Android"' })).toBe('Android');
  });

  it('returns undefined instead of guessing', () => {
    expect(describePlatform({})).toBeUndefined();
    expect(describePlatform({ ua: 'clash.meta/v1.19.0' })).toBeUndefined();
    expect(describePlatform({ ua: 'curl/8.4.0' })).toBeUndefined();
    // 不认识的值也不猜：UA 也没有系统信息 ⇒ undefined。
    expect(describePlatform({ ua: 'Aiko/1.0', secChUaPlatform: '"Fuchsia"' })).toBeUndefined();
    // 空串等同于没带这个头。
    expect(describePlatform({ ua: CHROME_UA, secChUaPlatform: '""' })).toBe('Windows 10/11');
  });
});
