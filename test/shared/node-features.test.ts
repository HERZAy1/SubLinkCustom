/**
 * Capability badges for the preview node list.
 *
 * The drawer shows「节点 · 协议 · 技术栈」and must never leak the address/port, so every
 * assertion here is about protocol features only. `udp: false` matters too: a node that
 * cannot carry UDP must not advertise `UDP`.
 */
import { describe, expect, it } from 'vitest';
import type { ProxyNode } from '../../src/shared/types';
import { describeNodeFeatures } from '../../src/shared/node-features';

function node(overrides: Record<string, unknown>): ProxyNode {
  return { name: 'n', type: 'vless', server: '192.0.2.10', port: 443, ...overrides } as ProxyNode;
}

describe('describeNodeFeatures', () => {
  it('surfaces transport, security layer and UDP support of a VLESS node', () => {
    expect(
      describeNodeFeatures(
        node({
          network: 'ws',
          tls: true,
          'reality-opts': { 'public-key': 'x' },
          flow: 'xtls-rprx-vision',
          udp: true,
          xudp: true,
        }),
      ),
    ).toEqual(['WS', 'TLS', 'REALITY', 'XTLS', 'UDP', 'XUDP']);
  });

  it('keeps tcp implicit and skips tls when the node has neither', () => {
    expect(describeNodeFeatures(node({ network: 'tcp', udp: false }))).toEqual([]);
    expect(describeNodeFeatures(node({}))).toEqual([]);
  });

  it('treats trojan and the QUIC protocols as TLS even without the flag', () => {
    expect(describeNodeFeatures(node({ type: 'trojan' }))).toEqual(['TLS']);
    expect(describeNodeFeatures(node({ type: 'hysteria2' }))).toEqual(['TLS', 'QUIC']);
    expect(describeNodeFeatures(node({ type: 'tuic' }))).toEqual(['TLS', 'QUIC']);
  });

  it('labels shadowsocks plugins and gRPC transport', () => {
    expect(describeNodeFeatures(node({ type: 'ss', plugin: 'obfs' }))).toEqual(['OBFS']);
    expect(describeNodeFeatures(node({ type: 'ss', plugin: 'v2ray-plugin' }))).toEqual(['V2RAY-PLUGIN']);
    expect(describeNodeFeatures(node({ type: 'vmess', network: 'grpc', tls: true }))).toEqual(['GRPC', 'TLS']);
  });

  it('recognises xudp through packet-encoding and never repeats a badge', () => {
    expect(describeNodeFeatures(node({ type: 'vless', 'packet-encoding': 'xudp' }))).toEqual(['XUDP']);
    expect(describeNodeFeatures(node({ type: 'vless', tls: true, 'client-fingerprint': 'chrome' }))).toEqual([
      'TLS',
      'uTLS',
    ]);
  });
});
