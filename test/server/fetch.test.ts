/**
 * Fetcher tests: SSRF address classification, redirect re-validation, UA rotation,
 * body caps and timeout mapping — all against an injected fetch implementation.
 */
import { describe, expect, it, vi } from 'vitest';
import { assertUrlAllowed, FetchError, isBlockedAddress, SafeFetcher } from '../../src/server/fetch';

function response(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(['1.1.1.1', '8.8.8.8', '2001:4860:4860::8888', '2606:4700:4700::1111'])(
    'allows public %s',
    (address) => {
      expect(isBlockedAddress(address)).toBe(false);
    },
  );

  it('treats the fake-IP range as reachable unless the strict policy is requested', () => {
    // TUN/fake-IP hosts resolve every public name into 198.18.0.0/15.
    expect(isBlockedAddress('198.18.0.5')).toBe(false);
    expect(isBlockedAddress('198.18.0.5', { allowFakeIp: false })).toBe(true);
  });

  it('blocks malformed input', () => {
    expect(isBlockedAddress('not-an-ip')).toBe(true);
  });
});

describe('assertUrlAllowed', () => {
  it('rejects non-http protocols', async () => {
    await expect(assertUrlAllowed('file:///etc/passwd')).rejects.toThrow(/只允许 http/);
  });

  it('rejects private IP literals', async () => {
    await expect(assertUrlAllowed('http://127.0.0.1/sub')).rejects.toThrow(/拒绝访问/);
    await expect(assertUrlAllowed('http://[::1]/sub')).rejects.toThrow(/拒绝访问/);
  });

  it('rejects localhost names without resolving', async () => {
    const resolve = vi.fn(async () => ['1.1.1.1']);
    await expect(assertUrlAllowed('http://localhost:8080/x', resolve)).rejects.toThrow(/本机域名/);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('rejects hostnames that resolve to a private address', async () => {
    await expect(
      assertUrlAllowed('https://evil.example.com/sub', async () => ['93.184.216.34', '10.0.0.5']),
    ).rejects.toThrow(/私有或保留地址/);
  });

  it('accepts public hostnames', async () => {
    const url = await assertUrlAllowed('https://sub.example.com/a?b=1', async () => ['93.184.216.34']);
    expect(url.hostname).toBe('sub.example.com');
  });

  it('reports DNS failures as FetchError', async () => {
    await expect(
      assertUrlAllowed('https://nope.example.com/', async () => {
        throw new Error('ENOTFOUND');
      }),
    ).rejects.toBeInstanceOf(FetchError);
  });
});

describe('SafeFetcher', () => {
  const resolveHost = async (): Promise<string[]> => ['93.184.216.34'];

  it('rotates UA on 403 and remembers the working one', async () => {
    const calls: (string | undefined)[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const ua = (init?.headers as Record<string, string>)['user-agent'];
      calls.push(ua);
      if (ua === 'clash.meta') return response('blocked', 403);
      return response('proxies: []');
    });
    const fetcher = new SafeFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, resolveHost });
    const result = await fetcher.fetchText('https://sub.example.com/x');
    expect(calls[0]).toBe('clash.meta');
    expect(result.ua).toBe('ClashforWindows/0.20.39');
    expect(result.body).toBe('proxies: []');
  });

  it('tries an explicitly requested UA first', async () => {
    const calls: (string | undefined)[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push((init?.headers as Record<string, string>)['user-agent']);
      return response('ok');
    });
    const fetcher = new SafeFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, resolveHost });
    const result = await fetcher.fetchText('https://sub.example.com/x', 'Shadowrocket/2.2.9');
    expect(calls[0]).toBe('Shadowrocket/2.2.9');
    expect(result.ua).toBe('Shadowrocket/2.2.9');
  });

  it('always asks for a compressed body', async () => {
    // A panel that streams a 200 KB+ config uncompressed can cut the transfer off
    // halfway; asking for gzip keeps the wire body small enough to arrive whole.
    let sent: Record<string, string> = {};
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sent = init?.headers as Record<string, string>;
      return response('proxies: []');
    });
    const fetcher = new SafeFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, resolveHost });
    await fetcher.fetchText('https://sub.example.com/x');
    expect(sent['accept-encoding']).toMatch(/gzip/);
    expect(sent['accept-encoding']).not.toMatch(/identity/);
  });

  it('rotates UA on empty bodies and fails once every UA is exhausted', async () => {
    const fetchImpl = vi.fn(async () => response('  '));
    const fetcher = new SafeFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, resolveHost });
    await expect(fetcher.fetchText('https://sub.example.com/x')).rejects.toMatchObject({
      code: 'ua_exhausted',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('rejects bodies over the size cap', async () => {
    const fetchImpl = vi.fn(async () => response('x'.repeat(2048)));
    const fetcher = new SafeFetcher({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveHost,
      maxBytes: 1024,
    });
    await expect(fetcher.fetchText('https://sub.example.com/x')).rejects.toMatchObject({
      code: 'too_large',
    });
  });

  it('rejects redirects that point at a blocked address', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9000/internal' } }),
    );
    const fetcher = new SafeFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, resolveHost });
    await expect(fetcher.fetchText('https://sub.example.com/x')).rejects.toMatchObject({
      code: 'blocked_address',
    });
  });

  it('follows at most three redirects', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://sub.example.com/next' } }),
    );
    const fetcher = new SafeFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, resolveHost });
    await expect(fetcher.fetchText('https://sub.example.com/x')).rejects.toMatchObject({
      code: 'too_many_redirects',
    });
  });

  it('maps aborts to a timeout error', async () => {
    const fetchImpl = vi.fn(async () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    });
    const fetcher = new SafeFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, resolveHost });
    await expect(fetcher.fetchText('https://sub.example.com/x')).rejects.toMatchObject({
      code: 'timeout',
    });
  });

  it('surfaces non-retryable HTTP statuses immediately', async () => {
    const fetchImpl = vi.fn(async () => response('gone', 410));
    const fetcher = new SafeFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, resolveHost });
    await expect(fetcher.fetchText('https://sub.example.com/x')).rejects.toMatchObject({
      code: 'http_error',
      status: 410,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('returns bytes for binary payloads (mrs)', async () => {
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    const fetcher = new SafeFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, resolveHost });
    const result = await fetcher.fetchBytes('https://sub.example.com/r.mrs');
    expect([...result.bytes]).toEqual([1, 2, 3]);
  });
});
