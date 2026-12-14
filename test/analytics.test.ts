import { env, exports } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { analyticsEnabled, classifyDevice, classifyReferer, classifyRequestDevice, clearAnalyticsCache, INTERNAL_REFERER, isPrefetchRequest, isVerifiedBot, normalizeRefererHost, resolveDataset, shouldCountView } from '../src/lib/analytics';

const MAIN = 'https://share.example.com';
const ORIGIN = { origin: MAIN };

interface RecordedPoint {
  indexes?: unknown[];
  blobs?: unknown[];
  doubles?: unknown[];
}

let pendingFlushes: Promise<unknown>[] = [];

function makeCtx() {
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      const wrapped = Promise.resolve(p);
      waits.push(wrapped);
      pendingFlushes.push(wrapped);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: async () => {
      await Promise.allSettled(waits);
      waits.length = 0;
    },
  };
}

async function flushAll() {
  const copy = pendingFlushes.splice(0);
  await Promise.allSettled(copy);
}

function sqlResult<T extends Record<string, unknown>>(data: T[]): AnalyticsSQLResult<T> {
  return {
    data,
    rows: data.length,
    statistics: { elapsed_ms: 1, rows_read: data.length, bytes_read: 128 },
  };
}

function makeAnalyticsEnv(overrides: Partial<Env> = {}) {
  const points: RecordedPoint[] = [];
  const dataset: AnalyticsEngineDataset = {
    writeDataPoint(dp) {
      points.push(dp ?? {});
    },
  };
  const sqlQuery = vi.fn(async (_req: AnalyticsSQLQuery): Promise<AnalyticsSQLResult<any>> => sqlResult([]));
  const analyticsSql: AnalyticsSQLBinding = {
    query: sqlQuery as AnalyticsSQLBinding['query'],
  };
  const testEnv: Env = {
    ...(env as unknown as Env),
    ANALYTICS: dataset,
    ANALYTICS_SQL: analyticsSql,
    ANALYTICS_DATASET: '',
    ...overrides,
  };
  return { testEnv, points, sqlQuery };
}

function cookieFrom(res: Response, name: string): string {
  const all = res.headers.getSetCookie();
  const c = all.find((s) => s.startsWith(`__Host-${name}=`));
  if (!c) throw new Error(`cookie ${name} not set; got ${JSON.stringify(all)}`);
  return c.split(';')[0];
}

async function json<T = any>(res: Response, status?: number): Promise<T> {
  const text = await res.text();
  if (status !== undefined && res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${text}`);
  return text ? JSON.parse(text) : (null as T);
}

let session = '';
let token = '';

async function callWorker(testEnv: Env, url: string, init: RequestInit & { cf?: { country?: string } } = {}) {
  const { ctx } = makeCtx();
  const { cf, ...reqInit } = init;
  const req = new Request(url, { redirect: 'manual', ...reqInit }) as Request<unknown, IncomingRequestCfProperties<unknown>>;
  if (cf) {
    Object.defineProperty(req, 'cf', { value: cf, configurable: true });
  }
  return worker.fetch(req, testEnv, ctx);
}

async function api(path: string, init: RequestInit & { auth?: 'session' | 'token' | 'none'; env?: Env } = {}) {
  const headers = new Headers(init.headers);
  const auth = init.auth ?? 'token';
  if (auth === 'token') headers.set('authorization', `Bearer ${token}`);
  if (auth === 'session') {
    headers.set('cookie', session);
    headers.set('origin', MAIN);
  }
  if (init.env) return callWorker(init.env, `${MAIN}${path}`, { ...init, headers });
  return (exports as unknown as { default: Fetcher }).default.fetch(new Request(`${MAIN}${path}`, { redirect: 'manual', ...init, headers }));
}

async function createArtifact(body: BodyInit, contentType: string, query = '') {
  return json(await api(`/api/v1/artifacts${query}`, { method: 'POST', headers: { 'content-type': contentType }, body }), 201);
}

beforeAll(async () => {
  // Either this test file runs first (needs bootstrap) or after api.test.ts (password already set).
  const bootRes = await (exports as unknown as { default: Fetcher }).default.fetch(
    new Request(`${MAIN}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...ORIGIN },
      body: JSON.stringify({ username: 'admin', password: 'bootstrap-pass' }),
    }),
  );
  if (bootRes.status === 200) {
    const bootCookie = cookieFrom(bootRes, 'as_session');
    await json(
      await (exports as unknown as { default: Fetcher }).default.fetch(
        new Request(`${MAIN}/api/settings/password`, {
          method: 'PUT',
          headers: { cookie: bootCookie, 'content-type': 'application/json', ...ORIGIN },
          body: JSON.stringify({ new_password: 'correct horse battery' }),
        }),
      ),
      200,
    );
  } else {
    await bootRes.arrayBuffer();
  }

  const loginRes = await (exports as unknown as { default: Fetcher }).default.fetch(
    new Request(`${MAIN}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...ORIGIN },
      body: JSON.stringify({ username: 'admin', password: 'correct horse battery' }),
    }),
  );
  await json(loginRes, 200);
  session = cookieFrom(loginRes, 'as_session');

  const tk = await json(
    await api('/api/v1/tokens', {
      method: 'POST',
      auth: 'session',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'analytics-test' }),
    }),
    201,
  );
  token = tk.token;
});

afterEach(async () => {
  await flushAll();
  clearAnalyticsCache();
  vi.restoreAllMocks();
});

describe('analytics config & helpers', () => {
  it('gates analyticsEnabled on both ANALYTICS and ANALYTICS_SQL bindings', () => {
    const { testEnv } = makeAnalyticsEnv();
    expect(analyticsEnabled(testEnv)).toBe(true);
    expect(analyticsEnabled({ ...testEnv, ANALYTICS: undefined })).toBe(false);
    expect(analyticsEnabled({ ...testEnv, ANALYTICS_SQL: undefined })).toBe(false);
    expect(analyticsEnabled({ ...testEnv, ANALYTICS_SQL: {} as unknown as AnalyticsSQLBinding })).toBe(false);
    // Default Vitest env strips optional local wrangler.toml Analytics bindings for offline determinism.
    expect((env as unknown as Env).ANALYTICS).toBeUndefined();
    expect((env as unknown as Env).ANALYTICS_SQL).toBeUndefined();
    expect(analyticsEnabled(env as unknown as Env)).toBe(false);
  });

  it('validates dataset names safely', () => {
    const { testEnv } = makeAnalyticsEnv({ ANALYTICS_DATASET: 'custom_ds_01' });
    expect(resolveDataset(testEnv)).toBe('custom_ds_01');
    expect(resolveDataset({ ...testEnv, ANALYTICS_DATASET: '' })).toBe('artifacts_share_events');
    expect(() => resolveDataset({ ...testEnv, ANALYTICS_DATASET: 'bad-name; DROP' })).toThrow();
  });

  it('classifies and normalizes external, internal, and invalid referer hosts', () => {
    const { testEnv } = makeAnalyticsEnv();
    expect(classifyReferer('https://www.GitHub.com:443/user/repo?a=1', testEnv)).toBe('github.com');
    expect(classifyReferer('https://share.example.com/s/123', testEnv)).toBe(INTERNAL_REFERER);
    expect(classifyReferer('https://abc-share.example-content.com/page', testEnv)).toBe(INTERNAL_REFERER);
    expect(classifyReferer(null, testEnv)).toBe('');
    expect(normalizeRefererHost('https://www.GitHub.com:443/user/repo?a=1', testEnv)).toBe('github.com');
    expect(normalizeRefererHost('http://t.co/abc', testEnv)).toBe('t.co');
    expect(normalizeRefererHost('https://share.example.com/s/123', testEnv)).toBe('');
    expect(normalizeRefererHost('https://example-content.com/x', testEnv)).toBe('');
    expect(normalizeRefererHost('https://abc-share.example-content.com/page', testEnv)).toBe('');
    expect(normalizeRefererHost('javascript:alert(1)', testEnv)).toBe('');
    expect(normalizeRefererHost('not a url', testEnv)).toBe('');
    expect(normalizeRefererHost(null, testEnv)).toBe('');
  });

  it('classifies devices without external dependencies', () => {
    expect(classifyDevice(null)).toBe('cli');
    expect(classifyDevice('curl/8.4.0')).toBe('cli');
    expect(classifyDevice('python-requests/2.31.0')).toBe('cli');
    expect(classifyDevice('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)')).toBe('bot');
    expect(classifyDevice('Slackbot-LinkExpanding 1.0')).toBe('bot');
    expect(classifyDevice('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15')).toBe('tablet');
    expect(classifyDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148')).toBe('mobile');
    expect(classifyDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36')).toBe('desktop');
  });

  it('detects Cloudflare verified bots and browser prefetches in shouldCountView', () => {
    const browserUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36';
    const normal = new Request('https://example.com/', { headers: { 'user-agent': browserUa } });
    expect(isVerifiedBot(normal)).toBe(false);
    expect(isPrefetchRequest(normal)).toBe(false);
    expect(classifyRequestDevice(normal)).toBe('desktop');
    expect(shouldCountView(normal)).toBe(true);

    const verifiedBot = new Request('https://example.com/', { headers: { 'user-agent': browserUa } });
    Object.defineProperty(verifiedBot, 'cf', { value: { botManagement: { verifiedBot: true } } });
    expect(isVerifiedBot(verifiedBot)).toBe(true);
    expect(classifyRequestDevice(verifiedBot)).toBe('bot');
    expect(shouldCountView(verifiedBot)).toBe(false);

    expect(shouldCountView(new Request('https://example.com/', { headers: { 'user-agent': browserUa, 'sec-purpose': 'prefetch' } }))).toBe(false);
    expect(shouldCountView(new Request('https://example.com/', { headers: { 'user-agent': browserUa, 'sec-purpose': 'prefetch;prerender' } }))).toBe(false);
    expect(shouldCountView(new Request('https://example.com/', { headers: { 'user-agent': browserUa, purpose: 'prefetch' } }))).toBe(false);
    expect(shouldCountView(new Request('https://example.com/', { headers: { 'user-agent': 'curl/8.4.0' } }))).toBe(false);
    expect(shouldCountView(new Request('https://example.com/'))).toBe(false);
  });
});

describe('analytics write paths', () => {
  it('writes no data points and reports disabled when config is incomplete', async () => {
    const a = await createArtifact('<h1>hi</h1>', 'text/html', '?visibility=public&title=Disabled');
    const { testEnv, points } = makeAnalyticsEnv({ ANALYTICS_SQL: undefined });

    const me = await json(await api('/api/auth/me', { auth: 'session', env: testEnv }), 200);
    expect(me.analytics_enabled).toBe(false);
    expect(await json(await api('/api/v1/analytics', { env: testEnv }), 200)).toEqual({ enabled: false });
    expect(await json(await api(`/api/v1/artifacts/${a.id}/analytics`, { env: testEnv }), 200)).toEqual({ enabled: false });
    expect(await json(await api(`/api/v1/analytics`, { env: { ...testEnv, ANALYTICS: undefined, ANALYTICS_SQL: makeAnalyticsEnv().testEnv.ANALYTICS_SQL } }), 200)).toEqual({ enabled: false });

    const res = await callWorker(testEnv, a.content_url, { headers: { 'user-agent': 'Mozilla/5.0 Chrome/120.0' } });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    await flushAll();
    expect(points).toHaveLength(0);
  });

  it('records HTML and Markdown views under internal artifact.id across link regeneration', async () => {
    const html = '<h1>Hello Analytics</h1>';
    const a = await createArtifact(html, 'text/html', '?visibility=public&title=HtmlView');
    const { testEnv, points } = makeAnalyticsEnv();

    const r1 = await callWorker(testEnv, a.content_url, {
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0',
        referer: 'https://www.news.ycombinator.com/item?id=1',
        'sec-fetch-dest': 'iframe',
      },
      cf: { country: 'US' },
    });
    expect(r1.status).toBe(200);
    await r1.arrayBuffer();
    await flushAll();

    expect(points).toHaveLength(1);
    expect(points[0].indexes).toEqual([a.id]);
    expect(points[0].blobs?.[0]).toBe('view');
    expect(points[0].blobs?.[1]).toMatch(/^[0-9a-f]{16}$/);
    expect(String(points[0].blobs?.[1])).not.toContain('203.0.113.10');
    expect(points[0].blobs?.[2]).toBe('US');
    expect(points[0].blobs?.[3]).toBe('news.ycombinator.com');
    expect(points[0].blobs?.[4]).toBe('desktop');
    expect(points[0].blobs?.[5]).toBe('index.html');
    expect(points[0].blobs?.[6]).toBe('public');
    expect(points[0].doubles).toEqual([1, html.length]);

    // Edge-cache hit on a repeat public HTML view also records a view.
    const r1Cached = await callWorker(testEnv, a.content_url, {
      headers: {
        'cf-connecting-ip': '203.0.113.11',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0',
      },
    });
    expect(r1Cached.status).toBe(200);
    await r1Cached.arrayBuffer();
    await flushAll();
    expect(points).toHaveLength(2);
    expect(points[1].indexes).toEqual([a.id]);
    expect(points[1].blobs?.[0]).toBe('view');

    // Regenerate link -> public_id changes, but Analytics Engine index remains internal a.id.
    const regen = await json(await api(`/api/v1/artifacts/${a.id}/regenerate-link`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }), 200);
    expect(regen.public_id).not.toBe(a.public_id);
    const r2 = await callWorker(testEnv, regen.content_url, {
      headers: { 'cf-connecting-ip': '203.0.113.10', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0' },
    });
    expect(r2.status).toBe(200);
    await r2.arrayBuffer();
    await flushAll();
    expect(points).toHaveLength(3);
    expect(points[2].indexes).toEqual([a.id]);
    expect(points[2].blobs?.[1]).toBe(points[0].blobs?.[1]); // same visitor in same UTC month

    // Password-protected Markdown view after unlocking.
    const md = '# Title\n\nBody\n';
    const m = await createArtifact(md, 'text/markdown', '?visibility=password&title=MdView&filename=notes.md');
    const locked = await callWorker(testEnv, m.content_url, { headers: { accept: 'text/html' } });
    expect(locked.status).toBe(401);
    await locked.arrayBuffer();
    await flushAll();
    expect(points).toHaveLength(3); // 401 unlock page does not record a view

    const unlock = await callWorker(testEnv, `${m.content_url}?pwd=${m.password}`);
    const unlockCookie = cookieFrom(unlock, 'as_unlock');
    const mdRes = await callWorker(testEnv, m.content_url, {
      headers: {
        cookie: unlockCookie,
        'sec-fetch-dest': 'document',
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148',
      },
      cf: { country: 'JP' },
    });
    expect(mdRes.status).toBe(200);
    await mdRes.arrayBuffer();
    await flushAll();
    expect(points).toHaveLength(4);
    expect(points[3].indexes).toEqual([m.id]);
    expect(points[3].blobs?.[0]).toBe('view');
    expect(points[3].blobs?.[2]).toBe('JP');
    expect(points[3].blobs?.[4]).toBe('mobile');
    expect(points[3].blobs?.[5]).toBe('notes.md');
    expect(points[3].blobs?.[6]).toBe('password');
    expect(points[3].doubles).toEqual([1, md.length]);
  });

  it('ignores owner preview, 404, static subresources, and HEAD requests', async () => {
    const form = new FormData();
    form.append('file', new File(['<link rel="stylesheet" href="s.css"><h1>Folder</h1>'], 'index.html', { type: 'text/html' }));
    form.append('file', new File(['body{color:red}'], 's.css', { type: 'text/css' }));
    const a = await json(await api('/api/v1/artifacts?visibility=public', { method: 'POST', body: form }), 201);
    const { testEnv, points } = makeAnalyticsEnv();

    // Owner preview
    const hop = await api(`/handoff?id=${a.id}&next=/`, { auth: 'session' });
    const ownerCookie = cookieFrom(await callWorker(testEnv, hop.headers.get('location')!), 'as_owner');
    await (await callWorker(testEnv, a.content_url, { headers: { cookie: ownerCookie, 'sec-fetch-dest': 'iframe' } })).arrayBuffer();

    // HEAD, 404, CSS subresource
    await (await callWorker(testEnv, a.content_url, { method: 'HEAD' })).arrayBuffer();
    const miss = await callWorker(testEnv, `${a.content_url}missing.html`);
    expect(miss.status).toBe(404);
    await miss.arrayBuffer();
    const css = await callWorker(testEnv, `${a.content_url}s.css`, { headers: { 'sec-fetch-dest': 'style' } });
    expect(css.status).toBe(200);
    await css.arrayBuffer();

    // 304 conditional request, 206 range request, and HTML fetch() (sec-fetch-dest: empty)
    const full = await callWorker(testEnv, a.content_url, { headers: { 'sec-fetch-dest': 'empty' } });
    expect(full.status).toBe(200);
    const etag = full.headers.get('etag')!;
    await full.arrayBuffer();
    const notMod = await callWorker(testEnv, a.content_url, { headers: { 'sec-fetch-dest': 'document', 'if-none-match': etag } });
    expect(notMod.status).toBe(304);
    await notMod.arrayBuffer();
    const partial = await callWorker(testEnv, a.content_url, { headers: { 'sec-fetch-dest': 'document', range: 'bytes=0-3' } });
    expect(partial.status).toBe(206);
    await partial.arrayBuffer();
    await flushAll();

    expect(points).toHaveLength(0);
  });

  it('classifies viewer iframes, direct landings, and internal folder navigations without double-counting', async () => {
    const form = new FormData();
    form.append('file', new File(['<a href="page2.html">p2</a>'], 'index.html', { type: 'text/html' }));
    form.append('file', new File(['<p>page 2</p>'], 'page2.html', { type: 'text/html' }));
    const folder = await json(await api('/api/v1/artifacts?visibility=public&title=MultiPage', { method: 'POST', body: form }), 201);
    const { testEnv, points } = makeAnalyticsEnv();

    // 1. Direct landing on /s/:pid (no Referer) -> referral with blob4 = ''
    const directShare = await callWorker(testEnv, `${MAIN}/s/${folder.public_id}`);
    expect(directShare.status).toBe(200);
    await directShare.arrayBuffer();
    // 2. Realistic share-page iframe request (sec-fetch-dest: iframe + Referer: MAIN/) -> view with blob4 = '(internal)'
    const iframeWithRef = await callWorker(testEnv, folder.content_url, {
      headers: { referer: `${MAIN}/`, 'sec-fetch-dest': 'iframe' },
    });
    expect(iframeWithRef.status).toBe(200);
    await iframeWithRef.arrayBuffer();
    // 3. Privacy-stripped share-page iframe (sec-fetch-dest: iframe, NO Referer) -> also '(internal)' so direct landing isn't double-counted
    const iframeNoRef = await callWorker(testEnv, folder.content_url, {
      headers: { 'sec-fetch-dest': 'iframe' },
    });
    expect(iframeNoRef.status).toBe(200);
    await iframeNoRef.arrayBuffer();
    // 4. Direct top-level content-host request (sec-fetch-dest: document, NO Referer) -> view with blob4 = ''
    const directTop = await callWorker(testEnv, folder.content_url, {
      headers: { 'sec-fetch-dest': 'document' },
    });
    expect(directTop.status).toBe(200);
    await directTop.arrayBuffer();
    // 5. Folder page 2 navigation (internal Referer: content_url) -> view with blob4 = '(internal)'
    const p2 = await callWorker(testEnv, `${folder.content_url}page2.html`, {
      headers: { referer: folder.content_url, 'sec-fetch-dest': 'document' },
    });
    expect(p2.status).toBe(200);
    await p2.arrayBuffer();
    await flushAll();

    expect(points).toHaveLength(5);
    expect(points[0].blobs?.[0]).toBe('referral');
    expect(points[0].blobs?.[3]).toBe('');
    expect(points[1].blobs?.[0]).toBe('view');
    expect(points[1].blobs?.[3]).toBe(INTERNAL_REFERER);
    expect(points[2].blobs?.[0]).toBe('view');
    expect(points[2].blobs?.[3]).toBe(INTERNAL_REFERER);
    expect(points[3].blobs?.[0]).toBe('view');
    expect(points[3].blobs?.[3]).toBe('');
    expect(points[4].blobs?.[0]).toBe('view');
    expect(points[4].blobs?.[3]).toBe(INTERNAL_REFERER);

    // Throwing writeDataPoint must never turn content, viewer, or download into 500
    const brokenEnv: Env = {
      ...testEnv,
      ANALYTICS: {
        writeDataPoint() {
          throw new Error('AE write failed');
        },
      },
    };
    const safeView = await callWorker(brokenEnv, folder.content_url, { headers: { 'sec-fetch-dest': 'document' } });
    expect(safeView.status).toBe(200);
    await safeView.arrayBuffer();
    const safeShare = await callWorker(brokenEnv, `${MAIN}/s/${folder.public_id}`, { headers: { referer: 'https://x.com/post' } });
    expect(safeShare.status).toBe(200);
    await safeShare.arrayBuffer();
    await flushAll();
  });

  it('records external and direct referrals on /s/:pid and skips internal, HEAD, owner, or private artifacts', async () => {
    const pub = await createArtifact('<p>pub</p>', 'text/html', '?visibility=public');
    const priv = await createArtifact('<p>priv</p>', 'text/html', '?visibility=private');
    const { testEnv, points } = makeAnalyticsEnv();

    // Visitor with external referer -> records referral with host
    const ok = await callWorker(testEnv, `${MAIN}/s/${pub.public_id}`, {
      headers: { referer: 'https://www.github.com/org/repo', 'user-agent': 'Mozilla/5.0 Chrome/120.0' },
      cf: { country: 'DE' },
    });
    expect(ok.status).toBe(200);
    await ok.arrayBuffer();

    // Direct /s/:pid landing (missing referer) -> records referral with blob4 = ''
    const direct = await callWorker(testEnv, `${MAIN}/s/${pub.public_id}`, {
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/120.0' },
    });
    expect(direct.status).toBe(200);
    await direct.arrayBuffer();

    // Internal referer, HEAD, private unauthenticated, or owner -> no write
    await (await callWorker(testEnv, `${MAIN}/s/${pub.public_id}`, { headers: { referer: `${MAIN}/` } })).arrayBuffer();
    await (await callWorker(testEnv, `${MAIN}/s/${pub.public_id}`, { method: 'HEAD', headers: { referer: 'https://x.com/post' } })).arrayBuffer();
    await (await callWorker(testEnv, `${MAIN}/s/${pub.public_id}`, { method: 'HEAD' })).arrayBuffer();
    await (await callWorker(testEnv, `${MAIN}/s/${priv.public_id}`, { headers: { referer: 'https://x.com/post' } })).arrayBuffer();
    await (await callWorker(testEnv, `${MAIN}/s/${pub.public_id}`, { headers: { cookie: session, referer: 'https://x.com/post' } })).arrayBuffer();
    await flushAll();

    expect(points).toHaveLength(2);
    expect(points[0].indexes).toEqual([pub.id]);
    expect(points[0].blobs?.[0]).toBe('referral');
    expect(points[0].blobs?.[2]).toBe('DE');
    expect(points[0].blobs?.[3]).toBe('github.com');
    expect(points[0].blobs?.[5]).toBe('');
    expect(points[1].indexes).toEqual([pub.id]);
    expect(points[1].blobs?.[0]).toBe('referral');
    expect(points[1].blobs?.[3]).toBe('');
  });

  it('records source and zip downloads for visitors and ignores ?check=1 and owner downloads', async () => {
    const single = await createArtifact('<p>dl</p>', 'text/html', '?visibility=public&title=DlHtml');
    const form = new FormData();
    form.append('file', new File(['<p>a</p>'], 'index.html'));
    form.append('file', new File(['<p>b</p>'], 'sub.html'));
    const folder = await json(await api('/api/v1/artifacts?visibility=public&title=DlFolder', { method: 'POST', body: form }), 201);
    const { testEnv, points } = makeAnalyticsEnv();

    await json(await api('/api/settings', { method: 'PATCH', auth: 'session', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ visitor_download_enabled: true }) }), 200);
    try {
      // ?check=1 precheck -> no write
      await (await callWorker(testEnv, `${MAIN}/s/${single.public_id}/download?check=1`)).arrayBuffer();
      // HEAD downloads -> no write
      await (await callWorker(testEnv, `${MAIN}/s/${single.public_id}/download`, { method: 'HEAD' })).arrayBuffer();
      await (await callWorker(testEnv, `${MAIN}/s/${folder.public_id}/download`, { method: 'HEAD' })).arrayBuffer();
      // Owner download -> no write
      await (await callWorker(testEnv, `${MAIN}/s/${single.public_id}/download`, { headers: { cookie: session } })).arrayBuffer();
      await flushAll();
      expect(points).toHaveLength(0);

      // Visitor single source download
      const dl1 = await callWorker(testEnv, `${MAIN}/s/${single.public_id}/download`, { headers: { 'user-agent': 'Mozilla/5.0 Chrome/120.0' } });
      expect(dl1.status).toBe(200);
      await dl1.arrayBuffer();
      await flushAll();
      expect(points).toHaveLength(1);
      expect(points[0].indexes).toEqual([single.id]);
      expect(points[0].blobs?.[0]).toBe('download');
      expect(points[0].blobs?.[5]).toBe('source');
      expect(points[0].doubles).toEqual([1, '<p>dl</p>'.length]);

      // Visitor zip download (must read streaming body before flushing waitUntil)
      const dl2 = await callWorker(testEnv, `${MAIN}/s/${folder.public_id}/download`, { headers: { 'user-agent': 'Mozilla/5.0 Chrome/120.0' } });
      expect(dl2.status).toBe(200);
      await dl2.arrayBuffer();
      await flushAll();
      expect(points).toHaveLength(2);
      expect(points[1].indexes).toEqual([folder.id]);
      expect(points[1].blobs?.[0]).toBe('download');
      expect(points[1].blobs?.[5]).toBe('zip');
    } finally {
      await json(await api('/api/settings', { method: 'PATCH', auth: 'session', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ visitor_download_enabled: false }) }), 200);
    }
  });
});

describe('analytics read APIs', () => {
  it('requires authentication and validates parameters', async () => {
    const a = await createArtifact('<p>x</p>', 'text/html', '?visibility=public');
    const { testEnv } = makeAnalyticsEnv();

    expect((await api('/api/v1/analytics', { auth: 'none', env: testEnv })).status).toBe(401);
    expect((await api(`/api/v1/artifacts/${a.id}/analytics`, { auth: 'none', env: testEnv })).status).toBe(401);

    const me = await json(await api('/api/auth/me', { auth: 'session', env: testEnv }), 200);
    expect(me.analytics_enabled).toBe(true);
    const meToken = await json(await api('/api/auth/me', { auth: 'token', env: testEnv }), 200);
    expect(meToken.analytics_enabled).toBe(true);

    for (const bad of ['range=12h', 'range=all', 'range=toString', 'range=constructor', 'range=valueOf', 'range=__proto__', 'tz=abc', 'tz=900', 'tz=-800', 'tz=1.5', 'bots=2', 'bots=true']) {
      expect((await api(`/api/v1/analytics?${bad}`, { env: testEnv })).status, bad).toBe(400);
      expect((await api(`/api/v1/artifacts/${a.id}/analytics?${bad}`, { env: testEnv })).status, bad).toBe(400);
    }

    expect((await api('/api/v1/artifacts/00000000-0000-0000-0000-000000000000/analytics', { env: testEnv })).status).toBe(404);
    expect((await api('/api/v1/artifacts/not-a-uuid/analytics', { env: testEnv })).status).toBe(404);
  });

  it('queries ANALYTICS_SQL binding with parameters, backfills series, enriches top artifacts, and caches for 60s', async () => {
    const form = new FormData();
    form.append('file', new File(['<h1>Top</h1>'], 'index.html'));
    form.append('file', new File(['# Guide'], 'docs/guide.md'));
    const folder = await json(await api('/api/v1/artifacts?visibility=public&title=TopFolder', { method: 'POST', body: form }), 201);
    await env.DB.prepare('UPDATE artifacts SET view_count = 42 WHERE id = ?').bind(folder.id).run();

    const { testEnv, sqlQuery } = makeAnalyticsEnv({ ANALYTICS_DATASET: 'custom_events' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const calls: Array<{ query: string; params: Record<string, AnalyticsSQLParameter> }> = [];
    const nowSec = Math.floor(Date.now() / 1000);
    const shift = 86400 + 480 * 60;
    const todayBucket = Math.floor((nowSec + shift) / 86400) * 86400 - shift;

    sqlQuery.mockImplementation(async ({ query, params }) => {
      const p = (params ?? {}) as Record<string, AnalyticsSQLParameter>;
      calls.push({ query, params: p });
      expect(query).not.toMatch(/\bFORMAT\b/i);
      expect(query).not.toMatch(/\b(accountTag|zoneTag|_sample_interval)\b/i);
      expect(query).toContain('timestamp >= $start');
      expect(typeof p.start).toBe('string');
      expect(String(p.start)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

      if (query.includes('GROUP BY event') && !query.includes('GROUP BY bucket_ts')) {
        return sqlResult([
          { event: 'view', total: '25', uv: '10', no_ref: '11' },
          { event: 'referral', total: 10, uv: 0, no_ref: 4 },
          { event: 'download', total: '4', uv: '3', no_ref: '0' },
        ]);
      }
      if (query.includes('GROUP BY bucket_ts, event')) {
        return sqlResult([
          { bucket_ts: String(todayBucket), event: 'view', total: '15', uv: '7' },
          { bucket_ts: todayBucket, event: 'download', total: 2, uv: 2 },
        ]);
      }
      if (query.includes('blob3 AS code')) {
        return sqlResult([{ code: 'CN', views: '18' }, { code: 'US', views: 7 }]);
      }
      if (query.includes('blob4 AS host')) {
        return sqlResult([{ host: 'github.com', hits: '10' }]);
      }
      if (query.includes('blob5 AS device')) {
        return sqlResult([{ device: 'desktop', views: 20 }, { device: 'mobile', views: '5' }]);
      }
      if (query.includes('blob6 AS path')) {
        return sqlResult([{ path: 'docs/guide.md', views: 15 }, { path: 'index.html', views: 10 }]);
      }
      if (query.includes('index1 AS id') && query.includes('index1 IN')) {
        return sqlResult([{ id: folder.id, views: '42' }]);
      }
      if (query.includes('index1 AS id')) {
        return sqlResult([
          { id: folder.id, views: '25', visitors: '10' },
          { id: '11111111-1111-4111-8111-111111111111', views: 3, visitors: 2 },
        ]);
      }
      if (query.startsWith('SELECT COUNT(*) AS total FROM')) {
        return sqlResult([{ total: '42' }]);
      }
      return sqlResult([]);
    });

    // Per-artifact folder query (with session auth, tz=480, bots=0)
    const detailRes = await json(await api(`/api/v1/artifacts/${folder.id}/analytics?range=7d&tz=480&bots=0`, { auth: 'session', env: testEnv }), 200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(detailRes.enabled).toBe(true);
    expect(detailRes.range).toBe('7d');
    expect(detailRes.bucket).toBe('day');
    expect(detailRes.totals).toEqual({ views: 25, visitors: 10, downloads: 4, views_90d: 42 });
    expect(detailRes.series).toHaveLength(7);
    expect(detailRes.series[6]).toEqual({ ts: todayBucket, views: 15, visitors: 7, downloads: 2 });
    expect(detailRes.series[0].views).toBe(0);
    // Exact pure-addition direct formula: no_ref views (11) + no_ref referrals (4) = 15 (external /s/:pid referrals don't subtract).
    expect(detailRes.referrers).toEqual([
      { host: 'direct', count: 15 },
      { host: 'github.com', count: 10 },
    ]);
    expect(detailRes.paths).toEqual([
      { path: 'docs/guide.md', views: 15 },
      { path: 'index.html', views: 10 },
    ]);
    const rangeCalls = (list: typeof calls) => list.filter((c) => !c.query.startsWith('SELECT COUNT(*) AS total FROM') && !c.query.includes('index1 IN ('));
    expect(calls.every((c) => c.query.includes('FROM events.analyticsEngine."custom_events"'))).toBe(true);
    expect(calls.every((c) => (c.query.includes('index1 = $id') && c.params.id === folder.id) || (c.query.includes('index1 IN ($id0)') && c.params.id0 === folder.id))).toBe(true);
    expect(calls.every((c) => c.query.includes("blob5 NOT IN ('bot', 'cli')"))).toBe(true);
    expect(rangeCalls(calls).every((c) => c.params.start === new Date(detailRes.series[0].ts * 1000).toISOString())).toBe(true);
    expect(calls.some((c) => c.query.includes(`intDiv(toUnixTimestamp(timestamp) + ${shift}, 86400) * 86400 - ${shift} AS bucket_ts`))).toBe(true);
    expect(calls.some((c) => c.query.includes("countIf(blob4 = '') AS no_ref"))).toBe(true);
    expect(calls.some((c) => c.query.includes('blob4 != $internalRef') && c.params.internalRef === INTERNAL_REFERER && c.query.includes('AS hits'))).toBe(true);

    // Cached repeat call -> no new binding query calls
    const beforeCount = sqlQuery.mock.calls.length;
    const cachedRes = await json(await api(`/api/v1/artifacts/${folder.id}/analytics?range=7d&tz=480&bots=0`, { env: testEnv }), 200);
    expect(cachedRes).toEqual(detailRes);
    expect(sqlQuery.mock.calls.length).toBe(beforeCount);

    // Site-wide query with bots=1 and range=24h -> enriches top_artifacts from D1 (purged keeps kind/visibility null)
    calls.length = 0;
    const siteRes = await json(await api('/api/v1/analytics?range=24h&tz=0&bots=1', { env: testEnv }), 200);
    expect(siteRes.bucket).toBe('hour');
    expect(siteRes.series).toHaveLength(24);
    expect(rangeCalls(calls).every((c) => c.params.start === new Date(siteRes.series[0].ts * 1000).toISOString())).toBe(true);
    expect(calls.every((c) => !('id' in c.params))).toBe(true);
    expect(siteRes.totals.views_90d).toBe(42);
    expect(siteRes.top_artifacts).toEqual([
      { id: folder.id, title: 'TopFolder', kind: 'folder', visibility: 'public', deleted: false, views: 25, visitors: 10 },
      { id: '11111111-1111-4111-8111-111111111111', title: '', kind: null, visibility: null, deleted: true, views: 3, visitors: 2 },
    ]);
    expect(calls.every((c) => !c.query.includes("blob5 NOT IN ('bot', 'cli')"))).toBe(true);

    // Negative tz=-300 bucket alignment and concurrent in-flight deduplication
    calls.length = 0;
    const beforeDedupCount = sqlQuery.mock.calls.length;
    const [rA, rB] = await Promise.all([
      api(`/api/v1/artifacts/${folder.id}/analytics?range=7d&tz=-300&bots=0`, { env: testEnv }),
      api(`/api/v1/artifacts/${folder.id}/analytics?range=7d&tz=-300&bots=0`, { env: testEnv }),
    ]);
    const negTzRes = await json(rA, 200);
    expect(await json(rB, 200)).toEqual(negTzRes);
    expect(negTzRes.totals.views_90d).toBe(42);
    expect(sqlQuery.mock.calls.length - beforeDedupCount).toBe(6); // deduplicated into 6 range queries; views_90d reused from per-ID viewsCache
    expect(rangeCalls(calls).every((c) => c.params.start === new Date(negTzRes.series[0].ts * 1000).toISOString())).toBe(true);
    expect(calls.some((c) => c.query.includes(`toUnixTimestamp(timestamp) + ${86400 - 300 * 60}`))).toBe(true);

    // Changing artifact.kind or ANALYTICS_DATASET does not reuse stale cache entry
    await json(await api(`/api/v1/artifacts/${folder.id}/content`, { method: 'PUT', headers: { 'content-type': 'text/html' }, body: '<p>single</p>' }), 200);
    const afterKindCount = sqlQuery.mock.calls.length;
    const afterKindChange = await json(await api(`/api/v1/artifacts/${folder.id}/analytics?range=7d&tz=480&bots=0`, { env: testEnv }), 200);
    expect(afterKindChange.paths).toBeUndefined();
    expect(sqlQuery.mock.calls.length).toBeGreaterThan(afterKindCount);

    calls.length = 0;
    const beforeDatasetCount = sqlQuery.mock.calls.length;
    const otherDsRes = await api(`/api/v1/artifacts/${folder.id}/analytics?range=7d&tz=480&bots=0`, {
      env: { ...testEnv, ANALYTICS_DATASET: 'other_events' },
    });
    expect(otherDsRes.status).toBe(200);
    await otherDsRes.arrayBuffer();
    expect(sqlQuery.mock.calls.length).toBeGreaterThan(beforeDatasetCount);
    expect(calls.every((c) => c.query.includes('FROM events.analyticsEngine."other_events"'))).toBe(true);
  });

  it('reports dataset_missing without caching, retries retryable errors, and rejects non-retryable SQL errors as 502', async () => {
    const a = await createArtifact('<p>x</p>', 'text/html', '?visibility=public');
    const { testEnv, sqlQuery } = makeAnalyticsEnv();

    // Multi-page external landing via /s/:pid (no_ref = 0 on both view and referral) => direct = 0
    sqlQuery.mockImplementation(async ({ query }) => {
      if (query.startsWith('SELECT 1 AS ok FROM')) return sqlResult([{ ok: 1 }]);
      if (query.includes('GROUP BY event') && !query.includes('GROUP BY bucket_ts')) {
        return sqlResult([
          { event: 'view', total: 5, uv: 1, no_ref: 0 },
          { event: 'referral', total: 1, uv: 0, no_ref: 0 },
        ]);
      }
      if (query.includes('blob4 AS host')) return sqlResult([{ host: 'github.com', hits: 1 }]);
      return sqlResult([]);
    });
    const noInflatedDirect = await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=7d`, { env: testEnv }), 200);
    expect(noInflatedDirect.referrers).toEqual([{ host: 'github.com', count: 1 }]);
    expect(noInflatedDirect.dataset_missing).toBeUndefined();

    // Both direct /s/:pid landings (no_ref=2 on referral) and direct top-level content visits (no_ref=3 on view) sum cleanly even with external referrals present
    clearAnalyticsCache();
    sqlQuery.mockImplementation(async ({ query }) => {
      if (query.startsWith('SELECT 1 AS ok FROM')) return sqlResult([{ ok: 1 }]);
      if (query.includes('GROUP BY event') && !query.includes('GROUP BY bucket_ts')) {
        return sqlResult([
          { event: 'view', total: 10, uv: 6, no_ref: 3 },
          { event: 'referral', total: 6, uv: 0, no_ref: 2 },
        ]);
      }
      if (query.includes('blob4 AS host')) return sqlResult([{ host: 'github.com', hits: 4 }]);
      return sqlResult([]);
    });
    const combinedDirect = await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=7d`, { env: testEnv }), 200);
    expect(combinedDirect.referrers).toEqual([
      { host: 'direct', count: 5 },
      { host: 'github.com', count: 4 },
    ]);

    // Real production ANALYTICS_SQL behavior: unwritten/misconfigured dataset returns 0 rows (no throw);
    // existence probe `SELECT 1 AS ok ... LIMIT 1` returning [] triggers dataset_missing without caching.
    clearAnalyticsCache();
    sqlQuery.mockReset();
    sqlQuery.mockImplementation(async ({ query }) => {
      if (query.startsWith('SELECT COUNT(*) AS total FROM')) return sqlResult([{ total: 0 }]);
      return sqlResult([]);
    });
    const probeMissing = await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=30d`, { env: testEnv }), 200);
    expect(probeMissing.enabled).toBe(true);
    expect(probeMissing.dataset_missing).toBe(true);
    expect(probeMissing.totals.views).toBe(0);
    expect(probeMissing.series).toHaveLength(30);
    expect(sqlQuery.mock.calls.some(([req]) => req.query === 'SELECT 1 AS ok FROM events.analyticsEngine."artifacts_share_events" WHERE timestamp >= $start LIMIT 1')).toBe(true);
    const probeMissingCalls = sqlQuery.mock.calls.length;
    // Must not be cached in queryCache or viewsCache
    await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=30d`, { env: testEnv }), 200);
    expect(sqlQuery.mock.calls.length).toBe(probeMissingCalls * 2);

    // Existing dataset (probe returns [{ ok: 1 }]) with an artifact that genuinely has 0 traffic:
    // omits dataset_missing and caches normally.
    clearAnalyticsCache();
    sqlQuery.mockReset();
    sqlQuery.mockImplementation(async ({ query }) => {
      if (query.startsWith('SELECT 1 AS ok FROM')) return sqlResult([{ ok: 1 }]);
      if (query.startsWith('SELECT COUNT(*) AS total FROM')) return sqlResult([{ total: 0 }]);
      return sqlResult([]);
    });
    const existingZero = await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=30d`, { env: testEnv }), 200);
    expect(existingZero.enabled).toBe(true);
    expect(existingZero.dataset_missing).toBeUndefined();
    expect(existingZero.totals.views).toBe(0);
    const existingZeroCalls = sqlQuery.mock.calls.length;
    // Cached repeat call incurs 0 SQL queries
    await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=30d`, { env: testEnv }), 200);
    expect(sqlQuery.mock.calls.length).toBe(existingZeroCalls);

    // Defensive error fallback: non-retryable unknown dataset error -> dataset_missing without retrying or caching
    clearAnalyticsCache();
    sqlQuery.mockReset();
    sqlQuery.mockImplementation(async () => {
      throw Object.assign(new Error('Unknown dataset events.analyticsEngine."artifacts_share_events"'), { retryable: false });
    });
    const emptyRes = await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=30d`, { env: testEnv }), 200);
    expect(emptyRes.enabled).toBe(true);
    expect(emptyRes.dataset_missing).toBe(true);
    expect(emptyRes.series).toHaveLength(30);
    expect(emptyRes.totals.views).toBe(0);
    expect(emptyRes.countries).toEqual([]);
    const callsAfterMissing = sqlQuery.mock.calls.length;
    expect(callsAfterMissing).toBe(6); // 5 range queries + 1 views_90d query, zero retries

    // dataset_missing must NOT be cached: a subsequent query hits ANALYTICS_SQL.query() again.
    await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=30d`, { env: testEnv }), 200);
    expect(sqlQuery.mock.calls.length).toBe(callsAfterMissing * 2);

    // SQL column/syntax errors mentioning "not found" without dataset boundary match must return 502, log truncated msg, and not leak raw text.
    const errLogSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    sqlQuery.mockReset();
    const longErrMsg = `column blob99 not found (internal-debug-marker) ${'x'.repeat(600)}`;
    sqlQuery.mockImplementation(async () => {
      throw Object.assign(new Error(longErrMsg), { retryable: false });
    });
    const sqlErrRes = await api(`/api/v1/artifacts/${a.id}/analytics?range=30d`, { env: testEnv });
    expect(sqlErrRes.status).toBe(502);
    const sqlErrBody = await sqlErrRes.text();
    expect(sqlErrBody).toContain('analytics_upstream_error');
    expect(sqlErrBody).not.toContain('internal-debug-marker');
    expect(errLogSpy).toHaveBeenCalledWith('analytics sql failed', longErrMsg.slice(0, 500));
    expect(sqlQuery.mock.calls.length).toBeLessThanOrEqual(6); // no retries on non-retryable errors

    // Substring collision on dataset name (e.g. other_artifacts_share_events_2) must NOT trigger dataset_missing
    clearAnalyticsCache();
    sqlQuery.mockReset();
    sqlQuery.mockImplementation(async () => {
      throw Object.assign(new Error('Table other_artifacts_share_events_2 does not exist'), { retryable: false });
    });
    expect((await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv })).status).toBe(502);

    // Transient retryable error (e.g. 429/503) retries and succeeds
    clearAnalyticsCache();
    sqlQuery.mockReset();
    const failOnce = new Set<string>();
    sqlQuery.mockImplementation(async ({ query }) => {
      if (!failOnce.has(query)) {
        failOnce.add(query);
        throw Object.assign(new Error('429 Too Many Requests'), { retryable: true });
      }
      if (query.includes('index1 IN (')) {
        return sqlResult([{ id: a.id, views: 8 }]);
      }
      if (query.includes('GROUP BY event') && !query.includes('GROUP BY bucket_ts')) {
        return sqlResult([{ event: 'view', total: 8, uv: 3, no_ref: 8 }]);
      }
      return sqlResult([]);
    });
    const retriedOk = await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=7d`, { env: testEnv }), 200);
    expect(retriedOk.totals.views).toBe(8);
    expect(retriedOk.totals.views_90d).toBe(8);
    expect(sqlQuery.mock.calls.length).toBe(12); // each of the 6 queries failed once and succeeded on retry; active artifact skips existence probe

    // Persistent retryable error exhausts retries -> 502 (even if message mentions dataset), not cached
    clearAnalyticsCache();
    sqlQuery.mockReset();
    sqlQuery.mockImplementation(async () => {
      throw Object.assign(new Error('artifacts_share_events does not exist (temporary 503)'), { retryable: true });
    });
    const retryExhausted = await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv });
    expect(retryExhausted.status).toBe(502);
    const retryBody = await retryExhausted.text();
    expect(retryBody).toContain('analytics_upstream_error');
    expect(retryBody).not.toContain('temporary 503');
    expect(sqlQuery).toHaveBeenCalledTimes(3); // 1 initial + 2 retries

    // Upstream 502 error must not be cached; subsequent healthy response succeeds.
    sqlQuery.mockImplementation(async ({ query }) => {
      if (query.startsWith('SELECT 1 AS ok FROM')) return sqlResult([{ ok: 1 }]);
      return sqlResult([]);
    });
    const recovered = await json(await api('/api/v1/analytics?range=90d', { env: testEnv }), 200);
    expect(recovered.series).toHaveLength(90);
    expect(recovered.dataset_missing).toBeUndefined();

    // Malformed binding result -> 502
    clearAnalyticsCache();
    sqlQuery.mockImplementationOnce(async () => ({ data: null } as unknown as AnalyticsSQLResult<any>));
    const malformed = await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv });
    expect(malformed.status).toBe(502);
    expect(await malformed.text()).toContain('analytics_upstream_error');

    // Invalid dataset name returns 500 invalid_analytics_config
    const badDsRes = await api('/api/v1/analytics', { env: { ...testEnv, ANALYTICS_DATASET: 'bad-name;drop' } });
    expect(badDsRes.status).toBe(500);
    expect((await badDsRes.json<any>()).error.code).toBe('invalid_analytics_config');
  });

  it('skips D1 view_count writes when WAE is enabled, skips prefetch on view/referral, and tags verified bots', async () => {
    const a = await createArtifact('<h1>WAE only</h1>', 'text/html', '?visibility=public&title=WaeOnly');
    const { testEnv, points } = makeAnalyticsEnv();
    const browserUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36';

    const res = await callWorker(testEnv, a.content_url, {
      headers: { 'sec-fetch-dest': 'iframe', 'user-agent': browserUa },
    });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    await flushAll();

    // WAE recorded the view, while D1 view_count stayed 0 (no D1 write on view when WAE is enabled).
    expect(points).toHaveLength(1);
    expect(points[0].blobs?.[0]).toBe('view');
    expect((await json(await api(`/api/v1/artifacts/${a.id}`), 200)).view_count).toBe(0);

    // Browser prefetch skips both view and /s/:pid referral in WAE (and D1).
    const prefetchRes = await callWorker(testEnv, a.content_url, {
      headers: { 'sec-fetch-dest': 'document', 'user-agent': browserUa, 'sec-purpose': 'prefetch' },
    });
    expect(prefetchRes.status).toBe(200);
    await prefetchRes.arrayBuffer();
    const prefetchRef = await callWorker(testEnv, a.url, {
      headers: { 'user-agent': browserUa, 'sec-purpose': 'prefetch;prerender', referer: 'https://news.ycombinator.com/' },
    });
    expect(prefetchRef.status).toBe(200);
    await prefetchRef.arrayBuffer();
    await flushAll();
    expect(points).toHaveLength(1);

    // End-to-end Cloudflare verifiedBot with a desktop browser UA: tagged as 'bot' in WAE, and skips D1 view_count when WAE is off.
    const verifiedReqWae = new Request(a.content_url, { headers: { 'sec-fetch-dest': 'document', 'user-agent': browserUa } });
    Object.defineProperty(verifiedReqWae, 'cf', { value: { botManagement: { verifiedBot: true } } });
    const ctx1 = makeCtx();
    const botWaeRes = await worker.fetch(verifiedReqWae as unknown as Request<unknown, IncomingRequestCfProperties>, testEnv, ctx1.ctx);
    expect(botWaeRes.status).toBe(200);
    await botWaeRes.arrayBuffer();
    await ctx1.flush();
    expect(points).toHaveLength(2);
    expect(points[1].blobs?.[4]).toBe('bot');

    const verifiedReqNoWae = new Request(a.content_url, { headers: { 'sec-fetch-dest': 'document', 'user-agent': browserUa } });
    Object.defineProperty(verifiedReqNoWae, 'cf', { value: { botManagement: { verifiedBot: true } } });
    const ctx2 = makeCtx();
    const botD1Res = await worker.fetch(verifiedReqNoWae as unknown as Request<unknown, IncomingRequestCfProperties>, { ...testEnv, ANALYTICS: undefined }, ctx2.ctx);
    expect(botD1Res.status).toBe(200);
    await botD1Res.arrayBuffer();
    await ctx2.flush();
    expect((await json(await api(`/api/v1/artifacts/${a.id}`), 200)).view_count).toBe(0);
  });

  it('serves batch 90-day view counts via /api/v1/analytics/views with auth, validation, dedup, caching, and error handling', async () => {
    const a = await createArtifact('<p>a</p>', 'text/html', '?visibility=public&title=A');
    const b = await createArtifact('<p>b</p>', 'text/html', '?visibility=public&title=B');
    const { testEnv, sqlQuery } = makeAnalyticsEnv({ ANALYTICS_DATASET: 'views_ds' });

    // Requires authentication
    expect((await api(`/api/v1/analytics/views?ids=${a.id}`, { auth: 'none', env: testEnv })).status).toBe(401);

    // Disabled when WAE bindings are incomplete
    expect(await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: { ...testEnv, ANALYTICS_SQL: undefined } }), 200)).toEqual({ enabled: false });
    expect(await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: { ...testEnv, ANALYTICS: undefined } }), 200)).toEqual({ enabled: false });

    // Validation: empty ids returns empty map without upstream query; invalid UUID or >100 IDs return 400
    const sortedIds = [a.id, b.id].sort();
    sqlQuery.mockImplementation(async ({ query, params }) => {
      const p = (params ?? {}) as Record<string, AnalyticsSQLParameter>;
      expect(query).toContain('FROM events.analyticsEngine."views_ds"');
      expect(query).toContain("blob1 = 'view'");
      expect(query).toContain("blob5 NOT IN ('bot', 'cli')");
      expect(query).toContain('index1 IN ($id0, $id1)');
      expect(p.id0).toBe(sortedIds[0]);
      expect(p.id1).toBe(sortedIds[1]);
      expect(String(p.start)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      return sqlResult([{ id: a.id, views: '19' }]);
    });

    expect(await json(await api('/api/v1/analytics/views', { env: testEnv }), 200)).toEqual({ enabled: true, window_days: 90, views: {} });
    expect(sqlQuery).not.toHaveBeenCalled();

    expect((await api('/api/v1/analytics/views?ids=not-a-uuid', { env: testEnv })).status).toBe(400);
    const tooMany = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    expect((await api(`/api/v1/analytics/views?ids=${tooMany}`, { env: testEnv })).status).toBe(400);

    // Concurrent calls with differently-ordered / duplicate IDs deduplicate via viewsInFlight into 1 SQL call and cache.
    const [p1, p2] = await Promise.all([
      api(`/api/v1/analytics/views?ids=${b.id},${a.id},${b.id}`, { env: testEnv }),
      api(`/api/v1/analytics/views?ids=${a.id},${b.id}`, { env: testEnv }),
    ]);
    const r1 = await json(p1, 200);
    expect(r1).toEqual({ enabled: true, window_days: 90, views: { [a.id]: 19, [b.id]: 0 } });
    expect(await json(p2, 200)).toEqual(r1);
    expect(sqlQuery).toHaveBeenCalledTimes(1);

    const r3 = await json(await api(`/api/v1/analytics/views?ids=${a.id},${b.id}`, { env: testEnv }), 200);
    expect(r3).toEqual(r1);
    expect(sqlQuery).toHaveBeenCalledTimes(1);

    // range=90d in queryAnalytics still runs rolling views_90d query consistently via queryAnalyticsViews when bots=0.
    clearAnalyticsCache();
    const ninetyCalls: Array<{ query: string; params: Record<string, AnalyticsSQLParameter> }> = [];
    sqlQuery.mockImplementation(async ({ query, params }) => {
      const p = (params ?? {}) as Record<string, AnalyticsSQLParameter>;
      ninetyCalls.push({ query, params: p });
      if (query.includes('index1 IN (')) return sqlResult([{ id: a.id, views: 50 }]);
      if (query.includes('GROUP BY event') && !query.includes('GROUP BY bucket_ts')) return sqlResult([{ event: 'view', total: 30, uv: 10, no_ref: 0 }]);
      return sqlResult([]);
    });
    const ninety = await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=90d&tz=480&bots=0`, { env: testEnv }), 200);
    expect(ninety.totals.views_90d).toBe(50);
    expect(ninetyCalls.some((c) => c.query.includes('index1 IN ($id0)') && c.params.id0 === a.id)).toBe(true);

    // dataset_missing returns zeros without caching
    clearAnalyticsCache();
    sqlQuery.mockImplementation(async () => {
      throw Object.assign(new Error('Table views_ds does not exist'), { retryable: false });
    });
    const missing = await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv }), 200);
    expect(missing).toEqual({ enabled: true, dataset_missing: true, window_days: 90, views: { [a.id]: 0 } });
    const callsAfterMissing = sqlQuery.mock.calls.length;
    await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv }), 200);
    expect(sqlQuery.mock.calls.length).toBe(callsAfterMissing + 1);

    // Upstream 502 error is not cached
    clearAnalyticsCache();
    sqlQuery.mockImplementationOnce(async () => {
      throw new Error('Upstream error');
    });
    expect((await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv })).status).toBe(502);
    sqlQuery.mockImplementationOnce(async () => sqlResult([{ id: a.id, views: 7 }]));
    expect(await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv }), 200)).toEqual({
      enabled: true,
      window_days: 90,
      views: { [a.id]: 7 },
    });
  });

  it('caches views per artifact ID with partial hits and per-ID in-flight coalescing', async () => {
    const a = await createArtifact('<p>a</p>', 'text/html', '?visibility=public&title=PerIdA');
    const b = await createArtifact('<p>b</p>', 'text/html', '?visibility=public&title=PerIdB');
    const c = await createArtifact('<p>c</p>', 'text/html', '?visibility=public&title=PerIdC');
    const { testEnv, sqlQuery } = makeAnalyticsEnv({ ANALYTICS_DATASET: 'per_id_ds' });

    const counts: Record<string, number> = { [a.id]: 11, [b.id]: 22, [c.id]: 33 };
    const calls: Array<{ query: string; params: Record<string, AnalyticsSQLParameter> }> = [];
    const idsInParams = (p: Record<string, AnalyticsSQLParameter>) =>
      Object.entries(p)
        .filter(([k]) => /^id\d+$/.test(k))
        .map(([, v]) => String(v));

    sqlQuery.mockImplementation(async ({ query, params }) => {
      const p = (params ?? {}) as Record<string, AnalyticsSQLParameter>;
      calls.push({ query, params: p });
      const requested = new Set(idsInParams(p));
      const data = Object.entries(counts)
        .filter(([id]) => requested.has(id))
        .map(([id, views]) => ({ id, views }));
      return sqlResult(data);
    });

    // 1. Prime [a, b]
    const r1 = await json(await api(`/api/v1/analytics/views?ids=${a.id},${b.id}`, { env: testEnv }), 200);
    expect(r1).toEqual({ enabled: true, window_days: 90, views: { [a.id]: 11, [b.id]: 22 } });
    expect(sqlQuery).toHaveBeenCalledTimes(1);

    // 2. Subset [a] -> 0 upstream queries
    const r2 = await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv }), 200);
    expect(r2).toEqual({ enabled: true, window_days: 90, views: { [a.id]: 11 } });
    expect(sqlQuery).toHaveBeenCalledTimes(1);

    // 3. Partial hit [a, c] -> only c queried
    const r3 = await json(await api(`/api/v1/analytics/views?ids=${a.id},${c.id}`, { env: testEnv }), 200);
    expect(r3).toEqual({ enabled: true, window_days: 90, views: { [a.id]: 11, [c.id]: 33 } });
    expect(sqlQuery).toHaveBeenCalledTimes(2);
    expect(calls[1].query).toContain('index1 IN ($id0)');
    expect(idsInParams(calls[1].params)).toEqual([c.id]);

    // 4. Overlapping concurrent in-flight calls: [a, b] and [b, c] coalesce b without double-querying it
    clearAnalyticsCache();
    calls.length = 0;
    sqlQuery.mockClear();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    sqlQuery.mockImplementation(async ({ query, params }) => {
      const p = (params ?? {}) as Record<string, AnalyticsSQLParameter>;
      calls.push({ query, params: p });
      if (calls.length === 1) await firstGate;
      const requested = new Set(idsInParams(p));
      const data = Object.entries(counts)
        .filter(([id]) => requested.has(id))
        .map(([id, views]) => ({ id, views }));
      return sqlResult(data);
    });

    const p1 = api(`/api/v1/analytics/views?ids=${a.id},${b.id}`, { env: testEnv });
    const p2 = api(`/api/v1/analytics/views?ids=${b.id},${c.id}`, { env: testEnv });
    releaseFirst();
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(await json(res1, 200)).toEqual({ enabled: true, window_days: 90, views: { [a.id]: 11, [b.id]: 22 } });
    expect(await json(res2, 200)).toEqual({ enabled: true, window_days: 90, views: { [b.id]: 22, [c.id]: 33 } });
    expect(sqlQuery).toHaveBeenCalledTimes(2);
    expect(calls[1].query).toContain('index1 IN ($id0)');
    expect(idsInParams(calls[1].params)).toEqual([c.id]);
  });

  it('reuses list viewsCache on detail when bots=0, isolates bots=1, and caches site views_90d across range/tz', async () => {
    const a = await createArtifact('<p>detail</p>', 'text/html', '?visibility=public&title=ReuseDetail');
    const { testEnv, sqlQuery } = makeAnalyticsEnv({ ANALYTICS_DATASET: 'reuse_ds' });

    const sqls: string[] = [];
    sqlQuery.mockImplementation(async ({ query, params }) => {
      const p = (params ?? {}) as Record<string, AnalyticsSQLParameter>;
      sqls.push(query);
      if (query.includes('index1 IN (')) {
        return sqlResult([{ id: a.id, views: 77 }]);
      }
      if (query.startsWith('SELECT COUNT(*) AS total FROM')) {
        const isBots = !query.includes("blob5 NOT IN ('bot', 'cli')");
        const isSite = !query.includes('index1 = $id') || p.id !== a.id;
        return sqlResult([{ total: isSite ? (isBots ? 555 : 444) : 99 }]);
      }
      if (query.includes('GROUP BY event') && !query.includes('GROUP BY bucket_ts')) {
        return sqlResult([{ event: 'view', total: 10, uv: 5, no_ref: 0 }]);
      }
      return sqlResult([]);
    });

    // List page warms per-ID viewsCache for a.id
    const listViews = await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv }), 200);
    expect(listViews.views[a.id]).toBe(77);
    expect(sqls).toHaveLength(1);

    // Detail page (bots=0) reuses viewsCache with 0 extra views_90d WAE queries (only 5 range queries for single HTML)
    sqls.length = 0;
    const detailNoBots = await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=7d&tz=0&bots=0`, { env: testEnv }), 200);
    expect(detailNoBots.totals.views_90d).toBe(77);
    expect(sqls).toHaveLength(5);
    expect(sqls.some((s) => s.includes('index1 IN (') || s.startsWith('SELECT COUNT(*) AS total FROM'))).toBe(false);

    // Detail page (bots=1) must NOT reuse bot-excluded viewsCache
    sqls.length = 0;
    const detailBots = await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=7d&tz=0&bots=1`, { env: testEnv }), 200);
    expect(detailBots.totals.views_90d).toBe(99);
    expect(sqls).toHaveLength(6);
    expect(sqls.filter((s) => s.startsWith('SELECT COUNT(*) AS total FROM'))).toHaveLength(1);

    // Detail page (bots=1) with different range reuses independent views_90d cache
    sqls.length = 0;
    const detailBots24h = await json(await api(`/api/v1/artifacts/${a.id}/analytics?range=24h&tz=480&bots=1`, { env: testEnv }), 200);
    expect(detailBots24h.totals.views_90d).toBe(99);
    expect(sqls).toHaveLength(5);
    expect(sqls.some((s) => s.startsWith('SELECT COUNT(*) AS total FROM'))).toBe(false);

    // Site-wide analytics caches views_90d independently across range and tz switches
    sqls.length = 0;
    const site7d = await json(await api('/api/v1/analytics?range=7d&tz=0&bots=0', { env: testEnv }), 200);
    expect(site7d.totals.views_90d).toBe(444);
    expect(sqls.filter((s) => s.startsWith('SELECT COUNT(*) AS total FROM'))).toHaveLength(1);

    sqls.length = 0;
    const site24h = await json(await api('/api/v1/analytics?range=24h&tz=480&bots=0', { env: testEnv }), 200);
    expect(site24h.totals.views_90d).toBe(444);
    expect(sqls.filter((s) => s.startsWith('SELECT COUNT(*) AS total FROM'))).toHaveLength(0);

    // Switching bots=1 on site-wide uses a distinct views_90d cache key
    sqls.length = 0;
    const siteBots = await json(await api('/api/v1/analytics?range=24h&tz=480&bots=1', { env: testEnv }), 200);
    expect(siteBots.totals.views_90d).toBe(555);
    expect(sqls.filter((s) => s.startsWith('SELECT COUNT(*) AS total FROM'))).toHaveLength(1);
  });

  it('caps concurrent ANALYTICS_SQL queries to at most 6 on uncached site-wide queryAnalytics', async () => {
    const { testEnv, sqlQuery } = makeAnalyticsEnv({ ANALYTICS_DATASET: 'conc_ds' });
    let inFlightCount = 0;
    let maxInFlight = 0;
    let totalCalls = 0;

    sqlQuery.mockImplementation(async ({ query }) => {
      totalCalls++;
      inFlightCount++;
      if (inFlightCount > maxInFlight) maxInFlight = inFlightCount;
      await new Promise((r) => setTimeout(r, 10));
      inFlightCount--;
      if (query.startsWith('SELECT COUNT(*) AS total FROM')) return sqlResult([{ total: 1 }]);
      return sqlResult([]);
    });

    const res = await json(await api('/api/v1/analytics?range=7d&tz=0&bots=0', { env: testEnv }), 200);
    expect(res.enabled).toBe(true);
    expect(totalCalls).toBe(7); // active site incurs 0 extra existence-probe queries
    expect(maxInFlight).toBe(6);
  });

  it('does not cache zeros in viewsCache or independent views_90d cache when dataset is missing (both empty-probe and error paths)', async () => {
    const a = await createArtifact('<p>m1</p>', 'text/html', '?visibility=public&title=Miss1');
    const b = await createArtifact('<p>m2</p>', 'text/html', '?visibility=public&title=Miss2');
    const { testEnv, sqlQuery } = makeAnalyticsEnv({ ANALYTICS_DATASET: 'missing_ds' });

    // 1. Production empty-result + existence probe returning 0 rows -> dataset_missing: true, never cached
    const sqls: string[] = [];
    sqlQuery.mockImplementation(async ({ query }) => {
      sqls.push(query);
      if (query.startsWith('SELECT COUNT(*) AS total FROM')) return sqlResult([{ total: 0 }]);
      return sqlResult([]);
    });

    const pv1 = await json(await api(`/api/v1/analytics/views?ids=${a.id},${b.id}`, { env: testEnv }), 200);
    expect(pv1).toEqual({ enabled: true, dataset_missing: true, window_days: 90, views: { [a.id]: 0, [b.id]: 0 } });
    expect(sqls.filter((s) => s.startsWith('SELECT 1 AS ok FROM'))).toHaveLength(1);
    const pv2 = await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv }), 200);
    expect(pv2).toEqual({ enabled: true, dataset_missing: true, window_days: 90, views: { [a.id]: 0 } });
    expect(sqls.filter((s) => s.startsWith('SELECT 1 AS ok FROM'))).toHaveLength(2); // not cached

    // Existing dataset (probe returns [{ ok: 1 }]) with 0-view artifact -> omits dataset_missing and caches 0
    clearAnalyticsCache();
    sqls.length = 0;
    sqlQuery.mockImplementation(async ({ query }) => {
      sqls.push(query);
      if (query.startsWith('SELECT 1 AS ok FROM')) return sqlResult([{ ok: 1 }]);
      return sqlResult([]);
    });
    const ez1 = await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv }), 200);
    expect(ez1).toEqual({ enabled: true, window_days: 90, views: { [a.id]: 0 } });
    expect(sqls.filter((s) => s.startsWith('SELECT 1 AS ok FROM'))).toHaveLength(1);
    const ezCalls = sqls.length;
    const ez2 = await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv }), 200);
    expect(ez2).toEqual(ez1);
    expect(sqls.length).toBe(ezCalls); // cached 0 hit

    // Site-wide views_90d independent cache must not cache zeros on probe-detected dataset_missing across range changes
    clearAnalyticsCache();
    sqls.length = 0;
    sqlQuery.mockImplementation(async ({ query }) => {
      sqls.push(query);
      if (query.startsWith('SELECT COUNT(*) AS total FROM')) return sqlResult([{ total: 0 }]);
      return sqlResult([]);
    });
    const ps1 = await json(await api('/api/v1/analytics?range=7d&tz=0&bots=0', { env: testEnv }), 200);
    expect(ps1.dataset_missing).toBe(true);
    expect(sqls.filter((s) => s.startsWith('SELECT COUNT(*) AS total FROM'))).toHaveLength(1);
    expect(sqls.filter((s) => s.startsWith('SELECT 1 AS ok FROM'))).toHaveLength(1);

    sqls.length = 0;
    const ps2 = await json(await api('/api/v1/analytics?range=24h&tz=0&bots=0', { env: testEnv }), 200);
    expect(ps2.dataset_missing).toBe(true);
    expect(sqls.filter((s) => s.startsWith('SELECT COUNT(*) AS total FROM'))).toHaveLength(1);
    expect(sqls.filter((s) => s.startsWith('SELECT 1 AS ok FROM'))).toHaveLength(1);

    // 2. Defensive error-fallback path (if upstream throws unknown table/dataset)
    clearAnalyticsCache();
    sqls.length = 0;
    sqlQuery.mockReset();
    sqlQuery.mockImplementation(async ({ query }) => {
      sqls.push(query);
      throw Object.assign(new Error('Table missing_ds does not exist'), { retryable: false });
    });

    const v1 = await json(await api(`/api/v1/analytics/views?ids=${a.id},${b.id}`, { env: testEnv }), 200);
    expect(v1).toEqual({ enabled: true, dataset_missing: true, window_days: 90, views: { [a.id]: 0, [b.id]: 0 } });
    const v2 = await json(await api(`/api/v1/analytics/views?ids=${a.id}`, { env: testEnv }), 200);
    expect(v2).toEqual({ enabled: true, dataset_missing: true, window_days: 90, views: { [a.id]: 0 } });
    expect(sqlQuery).toHaveBeenCalledTimes(2);

    sqls.length = 0;
    const s1 = await json(await api('/api/v1/analytics?range=7d&tz=0&bots=0', { env: testEnv }), 200);
    expect(s1.dataset_missing).toBe(true);
    expect(sqls.filter((s) => s.startsWith('SELECT COUNT(*) AS total FROM'))).toHaveLength(1);

    sqls.length = 0;
    const s2 = await json(await api('/api/v1/analytics?range=24h&tz=0&bots=0', { env: testEnv }), 200);
    expect(s2.dataset_missing).toBe(true);
    expect(sqls.filter((s) => s.startsWith('SELECT COUNT(*) AS total FROM'))).toHaveLength(1);
  });

  it('truncates ASCII and multi-byte UTF-8 referer hosts and paths within byte budgets', async () => {
    const a = await createArtifact('<p>utf8</p>', 'text/html', '?visibility=public&title=Utf8Path');
    const { testEnv, points } = makeAnalyticsEnv();
    const asciiHost = `${'a'.repeat(60)}.${'b'.repeat(60)}.example.com`;
    expect(classifyReferer(`https://${asciiHost}/page`, testEnv)).toBe(asciiHost.slice(0, 128));
    expect(classifyReferer('https://short.example.com/page', testEnv)).toBe('short.example.com');

    // Exercise recordView path truncation for both short ASCII (fast path) and multi-byte UTF-8 (>256 bytes)
    const { recordView } = await import('../src/lib/analytics');
    const { ctx, flush } = makeCtx();
    const req = new Request(a.content_url, { headers: { 'user-agent': 'Mozilla/5.0 Chrome/130.0' } });
    recordView(testEnv, ctx, req, a, 'docs/index.html', 10);
    recordView(testEnv, ctx, req, a, '测'.repeat(100), 10); // 300 UTF-8 bytes -> max 85 chars (255 bytes)
    await flush();
    expect(points).toHaveLength(2);
    expect(points[0].blobs?.[5]).toBe('docs/index.html');
    expect(points[1].blobs?.[5]).toBe('测'.repeat(85));
    expect(new TextEncoder().encode(String(points[1].blobs?.[5])).byteLength).toBe(255);
  });
});
