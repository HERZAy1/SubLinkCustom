/**
 * Share-link parser: ss (incl. obfs / v2ray-plugin), ssr, vmess, vless (reality /
 * flow), trojan, hysteria2 and tuic. Unknown schemes are counted, never fatal.
 */
import type { ProxyNode } from '../../shared/types';
import { decodeBase64UrlSegment, decodeLooseBase64 } from '../util/base64';
import {
  asNonEmptyString,
  decodeComponent,
  isPlainObject,
  parsePort,
  splitHostPort,
  uniqueName,
} from './util';

export interface UriParseOutcome {
  nodes: ProxyNode[];
  errors: string[];
  skipped: number;
}

type ParseOutcome = { ok: true; node: ProxyNode } | { ok: false; error: string };

function fail(error: string): ParseOutcome {
  return { ok: false, error };
}

function applyAlpn(node: ProxyNode, raw: string | null): void {
  if (!raw) return;
  const values = raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '');
  if (values.length > 0) node.alpn = values;
}

function applyTransport(node: ProxyNode, network: string, params: URLSearchParams): void {
  const transport = network.toLowerCase();
  node.network = transport;
  if (transport === 'ws') {
    const path = params.get('path') ?? '/';
    const host = params.get('host');
    node['ws-opts'] = host ? { path, headers: { Host: host } } : { path };
    return;
  }
  if (transport === 'grpc') {
    const serviceName = params.get('serviceName') ?? params.get('path') ?? '';
    node['grpc-opts'] = { 'grpc-service-name': serviceName };
    return;
  }
  if (transport === 'h2' || transport === 'http') {
    const h2: Record<string, unknown> = { path: params.get('path') ?? '/' };
    const host = params.get('host');
    if (host) h2.host = [host];
    node['h2-opts'] = h2;
  }
}

function isTruthyFlag(value: string | null): boolean {
  if (!value) return false;
  const normalized = value.toLowerCase();
  return normalized === '1' || normalized === 'true';
}

/* ---------------------------------- ss ---------------------------------- */

function applySsPlugin(node: ProxyNode, query: string): void {
  if (query === '') return;
  const pluginRaw = new URLSearchParams(query).get('plugin');
  if (!pluginRaw) return;
  const tokens = pluginRaw
    .split(';')
    .map((token) => token.trim())
    .filter((token) => token !== '');
  const pluginName = tokens[0] ?? '';
  const options = new Map<string, string>();
  for (const token of tokens.slice(1)) {
    const eq = token.indexOf('=');
    // Bare flags such as `;tls` are significant for v2ray-plugin.
    if (eq < 0) {
      options.set(token.trim().toLowerCase(), 'true');
      continue;
    }
    options.set(token.slice(0, eq).trim().toLowerCase(), token.slice(eq + 1).trim());
  }
  if (/obfs/i.test(pluginName)) {
    node.plugin = 'obfs';
    const mode = options.get('obfs') ?? options.get('mode') ?? 'http';
    const host = options.get('obfs-host') ?? options.get('host');
    node['plugin-opts'] = host ? { mode, host } : { mode };
    return;
  }
  if (/v2ray-plugin/i.test(pluginName)) {
    node.plugin = 'v2ray-plugin';
    const pluginOpts: Record<string, unknown> = {
      mode: options.get('mode') ?? 'websocket',
      tls: options.has('tls'),
    };
    const host = options.get('host');
    const path = options.get('path');
    if (host) pluginOpts.host = host;
    if (path) pluginOpts.path = path;
    node['plugin-opts'] = pluginOpts;
  }
}

function parseSs(uri: string): ParseOutcome {
  const body = uri.slice('ss://'.length);
  const hashIndex = body.indexOf('#');
  const rawName = hashIndex >= 0 ? decodeComponent(body.slice(hashIndex + 1)) : '';
  let rest = hashIndex >= 0 ? body.slice(0, hashIndex) : body;
  const queryIndex = rest.indexOf('?');
  const query = queryIndex >= 0 ? rest.slice(queryIndex + 1) : '';
  rest = queryIndex >= 0 ? rest.slice(0, queryIndex) : rest;

  let credentials: string;
  let hostPart: string;
  const atIndex = rest.lastIndexOf('@');
  if (atIndex >= 0) {
    const userInfo = decodeComponent(rest.slice(0, atIndex));
    hostPart = rest.slice(atIndex + 1);
    credentials = userInfo.includes(':') ? userInfo : decodeLooseBase64(userInfo) ?? '';
  } else {
    const decoded = decodeLooseBase64(rest);
    if (!decoded) return fail('ss 链接无法解码');
    const decodedAt = decoded.lastIndexOf('@');
    if (decodedAt < 0) return fail('ss 链接缺少主机信息');
    credentials = decoded.slice(0, decodedAt);
    hostPart = decoded.slice(decodedAt + 1);
  }

  const colon = credentials.indexOf(':');
  if (colon <= 0) return fail('ss 链接缺少加密方式或密码');
  const target = splitHostPort(hostPart);
  if (!target) return fail('ss 链接端口无效');
  const node: ProxyNode = {
    name: rawName || `${target.host}:${target.port}`,
    type: 'ss',
    server: target.host,
    port: target.port,
    cipher: credentials.slice(0, colon),
    password: credentials.slice(colon + 1),
  };
  applySsPlugin(node, query);
  return { ok: true, node };
}

/* --------------------------------- ssr ---------------------------------- */

function parseSsr(uri: string): ParseOutcome {
  const decoded = decodeLooseBase64(uri.slice('ssr://'.length));
  if (!decoded) return fail('ssr 链接无法解码');
  const questionIndex = decoded.indexOf('/?');
  const mainPart = questionIndex >= 0 ? decoded.slice(0, questionIndex) : decoded;
  const queryPart = questionIndex >= 0 ? decoded.slice(questionIndex + 2) : '';
  const parts = mainPart.split(':');
  if (parts.length < 6) return fail('ssr 链接字段不足');
  const passwordEncoded = parts.pop() ?? '';
  const obfs = parts.pop() ?? '';
  const method = parts.pop() ?? '';
  const protocol = parts.pop() ?? '';
  const portRaw = parts.pop() ?? '';
  const host = parts.join(':');
  const port = parsePort(portRaw);
  if (host === '' || port === undefined) return fail('ssr 链接主机或端口无效');

  const params = new URLSearchParams(queryPart);
  const remarks = decodeBase64UrlSegment(params.get('remarks') ?? '');
  const node: ProxyNode = {
    name: remarks || `${host}:${port}`,
    type: 'ssr',
    server: host,
    port,
    password: decodeBase64UrlSegment(passwordEncoded),
    cipher: method,
    protocol,
    'protocol-param': decodeBase64UrlSegment(params.get('protoparam') ?? ''),
    obfs,
    'obfs-param': decodeBase64UrlSegment(params.get('obfsparam') ?? ''),
  };
  return { ok: true, node };
}

/* -------------------------------- vmess --------------------------------- */

function parseVmess(uri: string): ParseOutcome {
  const decoded = decodeLooseBase64(uri.slice('vmess://'.length));
  if (!decoded) return fail('vmess 链接无法解码');
  let raw: unknown;
  try {
    raw = JSON.parse(decoded) as unknown;
  } catch {
    return fail('vmess 链接 JSON 无效');
  }
  if (!isPlainObject(raw)) return fail('vmess 链接 JSON 不是对象');
  const server = asNonEmptyString(raw.add);
  const port = parsePort(raw.port);
  const uuid = asNonEmptyString(raw.id);
  if (!server || port === undefined || !uuid) return fail('vmess 链接缺少 add/port/id');

  const alterIdRaw = Number(asNonEmptyString(raw.aid) ?? '0');
  const node: ProxyNode = {
    name: asNonEmptyString(raw.ps) ?? `${server}:${port}`,
    type: 'vmess',
    server,
    port,
    uuid,
    alterId: Number.isFinite(alterIdRaw) ? alterIdRaw : 0,
    cipher: asNonEmptyString(raw.scy) ?? 'auto',
  };
  const network = asNonEmptyString(raw.net) ?? 'tcp';
  const host = asNonEmptyString(raw.host);
  const path = asNonEmptyString(raw.path) ?? '/';
  const tls = String(raw.tls ?? '').toLowerCase();
  node.network = network;
  if (tls === 'tls' || tls === 'xtls' || raw.tls === true) {
    node.tls = true;
    const sni = asNonEmptyString(raw.sni) ?? host;
    if (sni) node.servername = sni;
  }
  applyAlpn(node, asNonEmptyString(raw.alpn) ?? null);
  if (network === 'ws') {
    node['ws-opts'] = host ? { path, headers: { Host: host } } : { path };
  } else if (network === 'grpc') {
    node['grpc-opts'] = { 'grpc-service-name': path };
  } else if (network === 'h2' || network === 'http') {
    node['h2-opts'] = host ? { path, host: [host] } : { path };
  }
  return { ok: true, node };
}

/* -------------------------------- vless --------------------------------- */

function parseVless(uri: string): ParseOutcome {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return fail('vless 链接无效');
  }
  const uuid = decodeComponent(url.username);
  const port = parsePort(url.port);
  const server = url.hostname;
  if (!uuid || !server || port === undefined) return fail('vless 链接缺少 uuid/host/port');

  const params = url.searchParams;
  const node: ProxyNode = {
    name: decodeComponent(url.hash.replace(/^#/, '')) || `${server}:${port}`,
    type: 'vless',
    server,
    port,
    uuid,
  };
  const security = (params.get('security') ?? 'none').toLowerCase();
  const flow = params.get('flow');
  if (flow) node.flow = flow;
  if (security === 'tls' || security === 'reality' || security === 'xtls') {
    node.tls = true;
    const sni = params.get('sni') ?? params.get('peer') ?? params.get('host');
    if (sni) node.servername = sni;
  }
  const fingerprint = params.get('fp');
  if (fingerprint) node['client-fingerprint'] = fingerprint;
  if (security === 'reality') {
    const publicKey = params.get('pbk');
    const shortId = params.get('sid');
    node['reality-opts'] = {
      ...(publicKey ? { 'public-key': publicKey } : {}),
      ...(shortId ? { 'short-id': shortId } : {}),
    };
  }
  applyTransport(node, params.get('type') ?? 'tcp', params);
  applyAlpn(node, params.get('alpn'));
  if (isTruthyFlag(params.get('allowInsecure') ?? params.get('insecure'))) {
    node['skip-cert-verify'] = true;
  }
  return { ok: true, node };
}

/* -------------------------------- trojan -------------------------------- */

function parseTrojan(uri: string): ParseOutcome {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return fail('trojan 链接无效');
  }
  const password = decodeComponent(url.username);
  const port = parsePort(url.port);
  const server = url.hostname;
  if (!password || !server || port === undefined) return fail('trojan 链接缺少密码/host/port');

  const params = url.searchParams;
  const node: ProxyNode = {
    name: decodeComponent(url.hash.replace(/^#/, '')) || `${server}:${port}`,
    type: 'trojan',
    server,
    port,
    password,
  };
  const sni = params.get('sni') ?? params.get('peer');
  if (sni) node.sni = sni;
  applyTransport(node, params.get('type') ?? 'tcp', params);
  applyAlpn(node, params.get('alpn'));
  if (isTruthyFlag(params.get('allowInsecure') ?? params.get('insecure'))) {
    node['skip-cert-verify'] = true;
  }
  return { ok: true, node };
}

/* ------------------------------ hysteria2 ------------------------------- */

function parseHysteria2(uri: string): ParseOutcome {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return fail('hysteria2 链接无效');
  }
  const password = decodeComponent(
    url.password ? `${url.username}:${url.password}` : url.username,
  );
  const port = parsePort(url.port);
  const server = url.hostname;
  if (!password || !server || port === undefined) return fail('hysteria2 链接缺少密码/host/port');

  const params = url.searchParams;
  const node: ProxyNode = {
    name: decodeComponent(url.hash.replace(/^#/, '')) || `${server}:${port}`,
    type: 'hysteria2',
    server,
    port,
    password,
  };
  const sni = params.get('sni') ?? params.get('peer');
  if (sni) node.sni = sni;
  if (isTruthyFlag(params.get('insecure') ?? params.get('allowInsecure'))) {
    node['skip-cert-verify'] = true;
  }
  const obfs = params.get('obfs');
  if (obfs && obfs.toLowerCase() !== 'none') {
    node.obfs = obfs;
    const obfsPassword = params.get('obfs-password');
    if (obfsPassword) node['obfs-password'] = obfsPassword;
  }
  applyAlpn(node, params.get('alpn'));
  return { ok: true, node };
}

/* --------------------------------- tuic --------------------------------- */

function parseTuic(uri: string): ParseOutcome {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return fail('tuic 链接无效');
  }
  const uuid = decodeComponent(url.username);
  const password = decodeComponent(url.password);
  const port = parsePort(url.port);
  const server = url.hostname;
  if (!uuid || !server || port === undefined) return fail('tuic 链接缺少 uuid/host/port');

  const params = url.searchParams;
  const node: ProxyNode = {
    name: decodeComponent(url.hash.replace(/^#/, '')) || `${server}:${port}`,
    type: 'tuic',
    server,
    port,
    uuid,
    password,
  };
  const sni = params.get('sni') ?? params.get('peer');
  if (sni) node.sni = sni;
  applyAlpn(node, params.get('alpn'));
  const congestion = params.get('congestion_control') ?? params.get('congestion-controller');
  if (congestion) node['congestion-controller'] = congestion;
  const udpRelay = params.get('udp_relay_mode') ?? params.get('udp-relay-mode');
  if (udpRelay) node['udp-relay-mode'] = udpRelay;
  if (isTruthyFlag(params.get('allow_insecure') ?? params.get('insecure'))) {
    node['skip-cert-verify'] = true;
  }
  return { ok: true, node };
}

/* ------------------------------ dispatcher ------------------------------ */

/** Parse a single share link; never throws. */
export function parseUri(line: string): ParseOutcome {
  const trimmed = line.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('ss://')) return parseSs(trimmed);
  if (lower.startsWith('ssr://')) return parseSsr(trimmed);
  if (lower.startsWith('vmess://')) return parseVmess(trimmed);
  if (lower.startsWith('vless://')) return parseVless(trimmed);
  if (lower.startsWith('trojan://')) return parseTrojan(trimmed);
  if (lower.startsWith('hysteria2://') || lower.startsWith('hy2://')) return parseHysteria2(trimmed);
  if (lower.startsWith('tuic://')) return parseTuic(trimmed);
  return fail(`未支持的协议：${trimmed.slice(0, 16)}`);
}

/** Parse a newline-separated share-link list, de-duplicating node names. */
export function parseUriList(text: string): UriParseOutcome {
  const nodes: ProxyNode[] = [];
  const errors: string[] = [];
  const used = new Set<string>();
  let skipped = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('//')) continue;
    const outcome = parseUri(line);
    if (!outcome.ok) {
      errors.push(outcome.error);
      skipped += 1;
      continue;
    }
    nodes.push({ ...outcome.node, name: uniqueName(outcome.node.name, used) });
  }
  return { nodes, errors, skipped };
}
