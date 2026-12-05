/**
 * Clash/Mihomo profile reader: keeps `proxies` (field passthrough), `hosts` and the
 * `proxy-providers` URLs; drops rules / proxy-groups / dns / sniffer; removes the
 * airport's fake "traffic / expire" nodes.
 */
import type { ProxyNode } from '../../shared/types';
import type { ParseResult } from '../contracts';
import {
  asNonEmptyString,
  isInfoName,
  isPlainObject,
  normalizeHosts,
  parseInfoUserInfo,
  parsePort,
  uniqueName,
} from './util';

export interface ClashParseOptions {
  /** Source URL, used to resolve relative `proxy-providers` entries. */
  url?: string;
}

interface Candidate {
  node: ProxyNode;
  fingerprint: string;
}

function extractProviderUrls(doc: Record<string, unknown>, url?: string): string[] {
  const providers = doc['proxy-providers'];
  if (!isPlainObject(providers)) return [];
  const urls: string[] = [];
  for (const provider of Object.values(providers)) {
    if (!isPlainObject(provider)) continue;
    const rawUrl = asNonEmptyString(provider.url);
    if (!rawUrl) continue;
    if (url) {
      try {
        urls.push(new URL(rawUrl, url).toString());
        continue;
      } catch {
        /* fall through and keep the raw value */
      }
    }
    urls.push(rawUrl);
  }
  return urls;
}

function toCandidate(raw: unknown, index: number, errors: string[]): Candidate | undefined {
  if (!isPlainObject(raw)) {
    errors.push(`跳过第 ${index + 1} 个节点：不是对象`);
    return undefined;
  }
  const name = asNonEmptyString(raw.name) ?? `未命名节点 ${index + 1}`;
  const server = asNonEmptyString(raw.server);
  const port = parsePort(raw.port);
  if (!server || port === undefined) {
    errors.push(`跳过节点 ${name}：server 或 port 无效`);
    return undefined;
  }
  const type = asNonEmptyString(raw.type) ?? 'other';
  const node: ProxyNode = { ...raw, name, type, server, port };
  return { node, fingerprint: `${server}:${port}` };
}

/** Parse an already-decoded Clash YAML document. */
export function parseClashDocument(
  doc: Record<string, unknown>,
  options: ClashParseOptions = {},
): ParseResult {
  const errors: string[] = [];
  const rawProxies = Array.isArray(doc.proxies) ? doc.proxies : [];
  const candidates: Candidate[] = [];
  let skipped = 0;

  rawProxies.forEach((raw, index) => {
    const candidate = toCandidate(raw, index, errors);
    if (!candidate) {
      skipped += 1;
      return;
    }
    candidates.push(candidate);
  });

  // Fake nodes share server:port with a real node and advertise traffic/expiry.
  const fingerprintCounts = new Map<string, number>();
  for (const candidate of candidates) {
    fingerprintCounts.set(candidate.fingerprint, (fingerprintCounts.get(candidate.fingerprint) ?? 0) + 1);
  }

  const used = new Set<string>();
  const proxies: ProxyNode[] = [];
  const infoNames: string[] = [];
  for (const { node, fingerprint } of candidates) {
    const duplicated = (fingerprintCounts.get(fingerprint) ?? 0) > 1;
    if (isInfoName(node.name)) {
      // Keep the text: it usually carries the quota/expiry the HTTP header would have.
      infoNames.push(node.name);
      if (duplicated) {
        errors.push(`剔除信息行节点: ${node.name}`);
        skipped += 1;
        continue;
      }
    }
    proxies.push({ ...node, name: uniqueName(node.name, used) });
  }

  const result: ParseResult = {
    format: 'clash',
    proxies,
    hosts: normalizeHosts(doc.hosts),
    providerUrls: extractProviderUrls(doc, options.url),
    errors,
    skipped,
  };
  const userinfo = parseInfoUserInfo(infoNames);
  if (userinfo) result.userinfo = userinfo;
  return result;
}
