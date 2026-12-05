/**
 * Subscription parser entry point: detect the format, dispatch to the Clash or
 * share-link reader, and summarize the protocol distribution.
 */
import type { ProxyProtocol, ProxyNode } from '../../shared/types';
import type { ParseInput, ParseResult } from '../contracts';
import { parseClashDocument } from './clash';
import { detectFormat } from './detect';
import { parseUriList } from './uri';

const KNOWN_PROTOCOLS = new Set<string>([
  'ss',
  'ssr',
  'vmess',
  'vless',
  'trojan',
  'hysteria',
  'hysteria2',
  'tuic',
  'socks5',
  'http',
]);

/** Count nodes per protocol for the subscription list UI. */
export function summarizeProtocols(
  proxies: readonly ProxyNode[],
): Partial<Record<ProxyProtocol, number>> {
  const counts: Partial<Record<ProxyProtocol, number>> = {};
  for (const node of proxies) {
    const protocol = (KNOWN_PROTOCOLS.has(node.type) ? node.type : 'other') as ProxyProtocol;
    counts[protocol] = (counts[protocol] ?? 0) + 1;
  }
  return counts;
}

/** Parse any supported subscription body. Never throws — failures land in `errors`. */
export function parseSubscription(input: ParseInput): ParseResult {
  const detection = detectFormat(input);
  switch (detection.format) {
    case 'clash':
      return parseClashDocument(detection.doc ?? {}, { url: input.url });
    case 'base64':
    case 'uri-list': {
      const outcome = parseUriList(detection.decoded ?? input.content);
      return {
        format: detection.format,
        proxies: outcome.nodes,
        hosts: {},
        providerUrls: [],
        errors: outcome.errors,
        skipped: outcome.skipped,
      };
    }
    case 'singbox':
      return {
        format: 'singbox',
        proxies: [],
        hosts: {},
        providerUrls: [],
        errors: ['暂不支持 sing-box 订阅，请使用 Clash YAML 或分享链接'],
        skipped: 0,
      };
    default:
      return {
        format: 'unknown',
        proxies: [],
        hosts: {},
        providerUrls: [],
        errors: ['无法识别的订阅格式'],
        skipped: 0,
      };
  }
}

export { detectFormat } from './detect';
export { parseClashDocument } from './clash';
export { parseUri, parseUriList } from './uri';
