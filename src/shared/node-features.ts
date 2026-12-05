/**
 * Capability badges for the preview node list: only the technologies a node actually
 * uses (transport, security layer, UDP/QUIC support). Addresses, ports and credentials
 * are deliberately never part of the label — the preview is for telling nodes apart,
 * not for handing out working endpoints.
 */
import type { ProxyNode } from './types';

/** Protocols that always speak TLS, even when the payload omits `tls: true`. */
const IMPLICIT_TLS = new Set(['trojan', 'hysteria', 'hysteria2', 'tuic']);
/** QUIC-based protocols: no TCP transport at all. */
const QUIC_PROTOCOLS = new Set(['hysteria', 'hysteria2', 'tuic']);

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function describeNodeFeatures(node: ProxyNode): string[] {
  const type = text(node.type).toLowerCase();
  const features: string[] = [];

  // Transport: `tcp` is the default, everything else is worth a badge.
  const network = text(node.network).toLowerCase();
  if (network !== '' && network !== 'tcp') features.push(network.toUpperCase());

  if (node.tls === true || IMPLICIT_TLS.has(type)) features.push('TLS');
  if (node['reality-opts'] !== undefined && node['reality-opts'] !== null) features.push('REALITY');
  if (text(node.flow) !== '') features.push('XTLS');
  if (text(node['client-fingerprint']) !== '') features.push('uTLS');
  if (QUIC_PROTOCOLS.has(type)) features.push('QUIC');

  // Shadowsocks obfuscation plugin (`obfs` / `v2ray-plugin`).
  const plugin = text(node.plugin);
  if (plugin !== '') features.push(plugin === 'obfs' ? 'OBFS' : plugin.toUpperCase());

  if (node.udp === true) features.push('UDP');
  if (node.xudp === true || text(node['packet-encoding']).toLowerCase() === 'xudp') features.push('XUDP');

  return [...new Set(features)];
}
