/**
 * Share-link parser tests: ss/ssr/vmess/vless/trojan/hysteria2/tuic, unsupported
 * protocols, invalid ports and duplicate names.
 */
import { describe, expect, it } from 'vitest';
import { parseUri, parseUriList } from '../../src/server/parser/uri';
import { parseSubscription } from '../../src/server/parser';
import { encodeBase64Utf8 } from '../../src/server/util/base64';

describe('ss links', () => {
  it('parses SIP002 with base64 userinfo and obfs plugin', () => {
    const userinfo = Buffer.from('aes-256-gcm:secret-pass').toString('base64').replace(/=+$/, '');
    const link = `ss://${userinfo}@hk.example.com:8388/?plugin=obfs-local%3Bobfs%3Dhttp%3Bobfs-host%3Dbing.com#%F0%9F%87%AD%F0%9F%87%B0%20HK-01`;
    const outcome = parseUri(link);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.node).toMatchObject({
      type: 'ss',
      server: 'hk.example.com',
      port: 8388,
      cipher: 'aes-256-gcm',
      password: 'secret-pass',
      plugin: 'obfs',
      name: '🇭🇰 HK-01',
    });
    expect(outcome.node['plugin-opts']).toEqual({ mode: 'http', host: 'bing.com' });
  });

  it('parses the legacy fully-base64 form', () => {
    const payload = encodeBase64Utf8('ss-2022:pass@jp.example.com:8443');
    const outcome = parseUri(`ss://${payload}#JP`);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.node).toMatchObject({ server: 'jp.example.com', port: 8443, cipher: 'ss-2022', name: 'JP' });
  });

  it('parses v2ray-plugin with tls', () => {
    const userinfo = Buffer.from('aes-128-gcm:pw').toString('base64').replace(/=+$/, '');
    const outcome = parseUri(
      `ss://${userinfo}@ws.example.com:443?plugin=v2ray-plugin%3Bmode%3Dwebsocket%3Bhost%3Dcdn.example.com%3Bpath%3D%2Fws%3Btls#WS`,
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.node.plugin).toBe('v2ray-plugin');
    expect(outcome.node['plugin-opts']).toEqual({
      mode: 'websocket',
      tls: true,
      host: 'cdn.example.com',
      path: '/ws',
    });
  });
});

describe('other protocols', () => {
  it('parses vmess with ws + tls', () => {
    const config = {
      v: '2',
      ps: '美国 01',
      add: 'us.example.com',
      port: '443',
      id: '11111111-2222-3333-4444-555555555555',
      aid: '0',
      net: 'ws',
      type: 'none',
      host: 'cdn.example.com',
      path: '/ray',
      tls: 'tls',
      sni: 'sni.example.com',
    };
    const outcome = parseUri(`vmess://${encodeBase64Utf8(JSON.stringify(config))}`);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.node).toMatchObject({
      type: 'vmess',
      server: 'us.example.com',
      port: 443,
      uuid: '11111111-2222-3333-4444-555555555555',
      tls: true,
      servername: 'sni.example.com',
      network: 'ws',
    });
    expect(outcome.node['ws-opts']).toEqual({ path: '/ray', headers: { Host: 'cdn.example.com' } });
  });

  it('parses vless with reality and grpc', () => {
    const link =
      'vless://uuid-1234@1.2.3.4:443?encryption=none&security=reality&sni=www.example.com&fp=chrome&pbk=PUBKEY&sid=abcd&flow=xtls-rprx-vision&type=grpc&serviceName=gs#Reality';
    const outcome = parseUri(link);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.node).toMatchObject({
      type: 'vless',
      server: '1.2.3.4',
      port: 443,
      uuid: 'uuid-1234',
      tls: true,
      servername: 'www.example.com',
      flow: 'xtls-rprx-vision',
      'client-fingerprint': 'chrome',
      network: 'grpc',
    });
    expect(outcome.node['reality-opts']).toEqual({ 'public-key': 'PUBKEY', 'short-id': 'abcd' });
    expect(outcome.node['grpc-opts']).toEqual({ 'grpc-service-name': 'gs' });
  });

  it('parses trojan with ws transport', () => {
    const outcome = parseUri(
      'trojan://pa%24%24word@tr.example.com:443?sni=tr.example.com&type=ws&path=%2Fws&host=cdn.example.com&allowInsecure=1#Trojan',
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.node).toMatchObject({
      type: 'trojan',
      password: 'pa$$word',
      sni: 'tr.example.com',
      network: 'ws',
      'skip-cert-verify': true,
    });
    expect(outcome.node['ws-opts']).toEqual({ path: '/ws', headers: { Host: 'cdn.example.com' } });
  });

  it('parses hysteria2 with obfs', () => {
    const outcome = parseUri(
      'hy2://auth-token@hy.example.com:443?sni=hy.example.com&obfs=salamander&obfs-password=obfs-secret&insecure=1#HY2',
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.node).toMatchObject({
      type: 'hysteria2',
      server: 'hy.example.com',
      port: 443,
      password: 'auth-token',
      sni: 'hy.example.com',
      obfs: 'salamander',
      'obfs-password': 'obfs-secret',
      'skip-cert-verify': true,
    });
  });

  it('parses tuic with udp relay mode', () => {
    const outcome = parseUri(
      'tuic://uuid-tuic:tuic-pass@tu.example.com:443?sni=tu.example.com&alpn=h3&congestion_control=bbr&udp_relay_mode=native#TUIC',
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.node).toMatchObject({
      type: 'tuic',
      uuid: 'uuid-tuic',
      password: 'tuic-pass',
      alpn: ['h3'],
      'congestion-controller': 'bbr',
      'udp-relay-mode': 'native',
    });
  });

  it('parses ssr', () => {
    const password = Buffer.from('ssr-pass').toString('base64url');
    const remarks = Buffer.from('🇸🇬 SG').toString('base64url');
    const inner = `sg.example.com:8389:auth_aes128_md5:aes-256-cfb:tls1.2_ticket_auth:${password}/?remarks=${remarks}`;
    const outcome = parseUri(`ssr://${encodeBase64Utf8(inner).replace(/=+$/, '')}`);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.node).toMatchObject({
      type: 'ssr',
      server: 'sg.example.com',
      port: 8389,
      password: 'ssr-pass',
      cipher: 'aes-256-cfb',
      protocol: 'auth_aes128_md5',
      obfs: 'tls1.2_ticket_auth',
      name: '🇸🇬 SG',
    });
  });
});

describe('uri-list robustness', () => {
  it('skips unsupported protocols but keeps the rest', () => {
    const lines = [
      'ss://' + Buffer.from('aes-128-gcm:pw').toString('base64').replace(/=+$/, '') + '@a.example.com:80#A',
      'wireguard://nope@example.com:51820#WG',
      'not-a-link',
      '# a comment',
    ].join('\n');
    const outcome = parseUriList(lines);
    expect(outcome.nodes).toHaveLength(1);
    expect(outcome.skipped).toBe(2);
    expect(outcome.errors.some((error) => error.includes('未支持的协议'))).toBe(true);
  });

  it('rejects invalid ports', () => {
    const outcome = parseUriList('ss://YWVzLTEyOC1nY206cHc=@a.example.com:99999#bad');
    expect(outcome.nodes).toHaveLength(0);
    expect(outcome.skipped).toBe(1);
  });

  it('de-duplicates repeated names with #2', () => {
    const userinfo = Buffer.from('aes-128-gcm:pw').toString('base64').replace(/=+$/, '');
    const outcome = parseUriList(
      [`ss://${userinfo}@a.example.com:80#Same`, `ss://${userinfo}@b.example.com:81#Same`].join('\n'),
    );
    expect(outcome.nodes.map((node) => node.name)).toEqual(['Same', 'Same #2']);
  });

  it('parses a base64-wrapped subscription body', () => {
    const userinfo = Buffer.from('aes-128-gcm:pw').toString('base64').replace(/=+$/, '');
    const plain = `ss://${userinfo}@a.example.com:80#A\ntrojan://pw@b.example.com:443#B\n`;
    const encoded = encodeBase64Utf8(plain);
    const result = parseSubscription({ content: encoded });
    expect(result.format).toBe('base64');
    expect(result.proxies).toHaveLength(2);
  });

  it('reports unknown bodies instead of throwing', () => {
    const result = parseSubscription({ content: 'hello world, definitely not a subscription' });
    expect(result.format).toBe('unknown');
    expect(result.errors).toHaveLength(1);
  });
});
