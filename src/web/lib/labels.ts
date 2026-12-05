/**
 * UI label maps. Rule-source and category labels stay in `@shared/constants`
 * (single source of truth); this file only adds display details the web layer needs.
 */
import { CATEGORY_LABELS, SOURCE_LABELS } from '@shared/constants';
import type { ProxyProtocol, RuleCategory, RuleSource, SubscriptionView } from '@shared/types';

export { CATEGORY_LABELS, SOURCE_LABELS };

/** Rendering order of category sections / filter chips. */
export const CATEGORY_ORDER: readonly RuleCategory[] = [
  'base',
  'streaming',
  'ai',
  'social',
  'game',
  'dev',
  'shopping',
  'finance',
  'news',
  'office',
  'cloud',
  'other',
];

/** Rendering order of source filter chips. */
export const SOURCE_ORDER: readonly RuleSource[] = [
  'blackmatrix7',
  'loyalsoldier',
  'meta-rules',
  'builtin',
  'custom',
];

export const PROTOCOL_LABELS: Record<ProxyProtocol, string> = {
  ss: 'SS',
  ssr: 'SSR',
  vmess: 'VMess',
  vless: 'VLESS',
  trojan: 'Trojan',
  hysteria: 'Hysteria',
  hysteria2: 'Hy2',
  tuic: 'TUIC',
  socks5: 'SOCKS5',
  http: 'HTTP',
  other: '其他',
};

export type BadgeTone = 'ok' | 'error' | 'warn' | 'muted' | 'accent';

export const STATUS_LABELS: Record<SubscriptionView['status'], string> = {
  ok: '正常',
  error: '异常',
  unknown: '未抓取',
};

export const STATUS_TONES: Record<SubscriptionView['status'], BadgeTone> = {
  ok: 'ok',
  error: 'error',
  unknown: 'muted',
};

export const FORMAT_LABELS: Record<NonNullable<SubscriptionView['format']>, string> = {
  clash: 'Clash YAML',
  base64: 'Base64 分享',
  'uri-list': '节点链接',
  singbox: 'sing-box',
  unknown: '未知格式',
};

/** Stable tone per source so badges stay visually distinct. */
export const SOURCE_TONES: Record<RuleSource, BadgeTone> = {
  blackmatrix7: 'accent',
  loyalsoldier: 'ok',
  'meta-rules': 'warn',
  builtin: 'muted',
  custom: 'muted',
};

export function categoryLabel(category: RuleCategory): string {
  return CATEGORY_LABELS[category] ?? category;
}

export function sourceLabel(source: RuleSource): string {
  return SOURCE_LABELS[source] ?? source;
}

export function protocolLabel(protocol: string): string {
  return protocol in PROTOCOL_LABELS ? PROTOCOL_LABELS[protocol as ProxyProtocol] : protocol;
}
