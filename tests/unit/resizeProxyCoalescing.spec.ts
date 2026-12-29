import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import resizeProxyApp, {
  resetCookieCacheForTests,
  type Env,
} from '../../workers/resize-proxy/src/index';

const WEBP_BYTES = new Uint8Array([
  0x52,
  0x49,
  0x46,
  0x46, // RIFF
  0x10,
  0x00,
  0x00,
  0x00,
  0x57,
  0x45,
  0x42,
  0x50, // WEBP
  0x56,
  0x50,
  0x38,
  0x20,
]);

const CHALLENGE_HTML =
  '<html><body><script src="/aes.js"></script><script>c=toNumbers("0123456789abcdef0123456789abcdef");</script></body></html>';

const BASE_ENV: Env = {
  RESIZE_API_KEY: 'test-proxy-key',
  RESIZE_PHP_BACKEND: 'https://php.example.com',
  COOKIE_BRIDGE_URL: 'https://bridge.example.com/cookie',
  COOKIE_BRIDGE_KEY: 'bridge-secret',
};

function makeResizeRequest(query = 'w=300&q=70'): Request {
  return new Request(`http://localhost/resize?${query}`, {
    method: 'POST',
    headers: {
      'X-Api-Key': BASE_ENV.RESIZE_API_KEY!,
      'Content-Type': 'application/octet-stream',
    },
    body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHeader(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  if (init.headers instanceof Headers) return init.headers.get(name);
  if (Array.isArray(init.headers)) {
    const entry = init.headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return entry ? entry[1] : null;
  }
  const record = init.headers as Record<string, string>;
  const key = Object.keys(record).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? record[key] : null;
}

describe('resize-proxy isolate cookie coalescing and fetch timeouts', () => {
  beforeEach(() => {
    resetCookieCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetCookieCacheForTests();
  });

  it('coalesces 20 concurrent cold-start /resize requests into 1 upstream bridge fetch', async () => {
    let bridgeCalls = 0;
    let challengeCalls = 0;
    let phpCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        expect(init?.signal).toBeDefined();
        await sleep(25);
        return new Response(
          JSON.stringify({
            cookie: 'cold-start-cookie',
            expires: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/api/api.php')) {
        challengeCalls += 1;
        return new Response(CHALLENGE_HTML, { status: 200 });
      }

      if (url.includes('/resize/resize.php')) {
        phpCalls += 1;
        expect(init?.signal).toBeDefined();
        expect(getHeader(init, 'cookie')).toContain('__test=cold-start-cookie');
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV),
      ),
    );

    expect(bridgeCalls).toBe(1);
    expect(challengeCalls).toBe(0);
    expect(phpCalls).toBe(20);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/webp');
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('coalesces 20 concurrent /resize requests after cookie expiry into 1 upstream refresh', async () => {
    let bridgeCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, _init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        if (bridgeCalls === 1) {
          // expires - 60000 <= now => immediately expired on next request
          return new Response(
            JSON.stringify({
              cookie: 'expiring-cookie',
              expires: Date.now() + 30_000,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        await sleep(25);
        return new Response(
          JSON.stringify({
            cookie: 'renewed-cookie',
            expires: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // Prime cache with soon-expired cookie
    const primeRes = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);
    expect(primeRes.status).toBe(200);
    expect(bridgeCalls).toBe(1);

    // Burst of 20 concurrent requests sees expired cookie -> single coalesced refresh
    const burst = await Promise.all(
      Array.from({ length: 20 }, () =>
        resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV),
      ),
    );

    expect(bridgeCalls).toBe(2);
    for (const res of burst) {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/webp');
    }
  });

  it('coalesces 20 simultaneous challenge-HTML retries into 1 upstream refresh', async () => {
    let bridgeCalls = 0;
    let activeCookie = 'cookie-gen-1';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        await sleep(20);
        const cookie = bridgeCalls === 1 ? 'cookie-gen-1' : 'cookie-gen-2';
        return new Response(JSON.stringify({ cookie, expires: Date.now() + 3600_000 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('/resize/resize.php')) {
        const cookieHeader = getHeader(init, 'cookie') ?? '';
        if (!cookieHeader.includes(`__test=${activeCookie}`)) {
          return new Response(CHALLENGE_HTML, {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // Prime gen 1 cookie
    const prime = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);
    expect(prime.status).toBe(200);
    expect(bridgeCalls).toBe(1);

    // Backend rotates required cookie to gen 2; all 20 concurrent requests hit challenge HTML
    activeCookie = 'cookie-gen-2';
    const burst = await Promise.all(
      Array.from({ length: 20 }, () =>
        resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV),
      ),
    );

    expect(bridgeCalls).toBe(2); // Only 1 refresh for the entire 20-request retry burst
    for (const res of burst) {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/webp');
    }
  });

  it('does not wipe a newer cookie when a stale-generation retry arrives later', async () => {
    let bridgeCalls = 0;
    let phpAttempt = 0;
    let releaseSlowRequest!: () => void;
    const slowRequestGate = new Promise<void>((resolve) => {
      releaseSlowRequest = resolve;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        const cookie = bridgeCalls === 1 ? 'cookie-gen-1' : 'cookie-gen-2';
        return new Response(JSON.stringify({ cookie, expires: Date.now() + 3600_000 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('/resize/resize.php')) {
        const cookieHeader = getHeader(init, 'cookie') ?? '';
        if (cookieHeader.includes('__test=cookie-gen-2')) {
          return new Response(WEBP_BYTES, {
            status: 200,
            headers: { 'Content-Type': 'image/webp' },
          });
        }

        phpAttempt += 1;
        if (phpAttempt === 1) {
          // Prime request succeeds with gen 1
          return new Response(WEBP_BYTES, {
            status: 200,
            headers: { 'Content-Type': 'image/webp' },
          });
        }
        if (phpAttempt === 2) {
          // Request A gets challenge HTML immediately
          return new Response(CHALLENGE_HTML, {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        // Request B (also sent with gen 1) waits until Request A has already refreshed to gen 2
        await slowRequestGate;
        return new Response(CHALLENGE_HTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // 1. Prime cache with gen 1
    expect((await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV)).status).toBe(
      200,
    );
    expect(bridgeCalls).toBe(1);

    // 2. Start Request A and Request B concurrently (both grab gen 1 from cache)
    const reqA = resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);
    const reqB = resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);

    // Wait for Request A to finish refreshing to gen 2 and succeeding
    const resA = await reqA;
    expect(resA.status).toBe(200);
    expect(bridgeCalls).toBe(2);

    // Now let Request B's stale gen-1 challenge response return
    releaseSlowRequest();
    const resB = await reqB;
    expect(resB.status).toBe(200);
    // Must NOT have triggered a third bridge refresh or wiped gen 2
    expect(bridgeCalls).toBe(2);

    // 3. Subsequent Request C still hits the gen-2 cache without any refresh
    const resC = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);
    expect(resC.status).toBe(200);
    expect(bridgeCalls).toBe(2);
  });

  it('clears in-flight promise in finally so a failed refresh never wedges subsequent requests', async () => {
    let bridgeCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        if (bridgeCalls === 1) {
          return new Response('bridge down', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            cookie: 'recovered-cookie',
            expires: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/api/api.php')) {
        return new Response('<html>no challenge ciphertext</html>', {
          status: 200,
        });
      }

      if (url.includes('/resize/resize.php')) {
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const first = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);
    expect(first.status).toBe(502);
    const firstJson = (await first.json()) as { error: string };
    expect(firstJson.error).toContain('cookie retrieval failed');

    const second = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);
    expect(second.status).toBe(200);
    expect(bridgeCalls).toBe(2);
  });

  it('aborts a hung cookie bridge at timeout and falls back to solveChallengeLocally within budget', async () => {
    let bridgeCalls = 0;
    let bridgeAborted = false;
    let challengeCalls = 0;
    let receivedCookie = '';

    const envWithShortTimeout: Env = {
      ...BASE_ENV,
      COOKIE_BRIDGE_TIMEOUT_MS: '60',
      CHALLENGE_TIMEOUT_MS: '2000',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error('Expected AbortSignal on bridge fetch'));
            return;
          }
          if (signal.aborted) {
            bridgeAborted = true;
            reject(signal.reason ?? new Error('aborted'));
            return;
          }
          signal.addEventListener('abort', () => {
            bridgeAborted = true;
            reject(signal.reason ?? new Error('aborted'));
          });
        });
      }

      if (url.endsWith('/api/api.php')) {
        challengeCalls += 1;
        expect(init?.signal).toBeDefined();
        return new Response(CHALLENGE_HTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }

      if (url.includes('/resize/resize.php')) {
        receivedCookie = getHeader(init, 'cookie') ?? '';
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const t0 = Date.now();
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        resizeProxyApp.request(makeResizeRequest(), undefined, envWithShortTimeout),
      ),
    );
    const elapsedMs = Date.now() - t0;

    expect(bridgeCalls).toBe(1);
    expect(bridgeAborted).toBe(true);
    expect(challengeCalls).toBe(1);
    expect(receivedCookie).toMatch(/__test=[a-f0-9]{32}/);
    expect(elapsedMs).toBeLessThan(1500);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/webp');
    }
  });

  it('aborts a stalled upstream PHP resize fetch at PHP_RESIZE_TIMEOUT_MS and returns HTTP 502', async () => {
    let phpAborted = false;
    const envWithShortPhpTimeout: Env = {
      ...BASE_ENV,
      PHP_RESIZE_TIMEOUT_MS: '60',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        return new Response(
          JSON.stringify({
            cookie: 'valid-cookie',
            expires: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error('Expected AbortSignal on PHP fetch'));
            return;
          }
          signal.addEventListener('abort', () => {
            phpAborted = true;
            reject(signal.reason ?? new Error('The operation was aborted due to timeout'));
          });
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const t0 = Date.now();
    const res = await resizeProxyApp.request(
      makeResizeRequest(),
      undefined,
      envWithShortPhpTimeout,
    );
    const elapsedMs = Date.now() - t0;

    expect(phpAborted).toBe(true);
    expect(res.status).toBe(502);
    expect(elapsedMs).toBeLessThan(1500);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain('php resize error:');
  });
});
