import { env, exports } from 'cloudflare:workers';
import { strFromU8, unzipSync } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ArtifactRow, Env } from '../src/env';
import worker from '../src/index';
import { sha256Hex, signPayload } from '../src/lib/crypto';
import { now } from '../src/lib/http';
import { resolveReadyVersion } from '../src/lib/store';

const MAIN = 'https://share.example.com';
const ORIGIN = { origin: MAIN };
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36';
const content = (id: string, version?: number) =>
  `https://${id}${version !== undefined ? `-v${version}` : ''}-share.example-content.com`;

function fetchRaw(url: string, init: RequestInit = {}): Promise<Response> {
  return (exports as unknown as { default: Fetcher }).default.fetch(new Request(url, { redirect: 'manual', ...init }));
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

function makeAnalyticsEnv() {
  const points: Array<Record<string, unknown>> = [];
  const dataset: AnalyticsEngineDataset = {
    writeDataPoint(dp) {
      points.push((dp ?? {}) as Record<string, unknown>);
    },
  };
  const analyticsSql: AnalyticsSQLBinding = {
    async query<T extends Record<string, unknown>>() {
      return { data: [] as T[], rows: 0, statistics: { elapsed_ms: 1, rows_read: 0, bytes_read: 0 } };
    },
  };
  const testEnv: Env = {
    ...(env as unknown as Env),
    ANALYTICS: dataset,
    ANALYTICS_SQL: analyticsSql,
    ANALYTICS_DATASET: '',
  };
  return { testEnv, points };
}

async function callWorker(testEnv: Env, url: string, init: RequestInit = {}) {
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      waits.push(Promise.resolve(p));
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  const res = await worker.fetch(new Request(url, { redirect: 'manual', ...init }) as Request<unknown, IncomingRequestCfProperties<unknown>>, testEnv, ctx);
  return { res, flush: () => Promise.allSettled(waits) };
}

let session = '';
let token = '';

async function loginOwner(): Promise<string> {
  const res = await fetchRaw(`${MAIN}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...ORIGIN },
    body: JSON.stringify({ username: 'admin', password: 'preview secret password' }),
  });
  await json(res, 200);
  return cookieFrom(res, 'as_session');
}

async function api(path: string, init: RequestInit & { auth?: 'session' | 'token' | 'none'; sessionCookie?: string } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const auth = init.auth ?? 'token';
  if (auth === 'token') headers.set('authorization', `Bearer ${token}`);
  if (auth === 'session') {
    headers.set('cookie', init.sessionCookie ?? session);
    headers.set('origin', MAIN);
  }
  return fetchRaw(`${MAIN}${path}`, { ...init, headers });
}

async function authCookieFromFrameUrl(frameUrl: string, expectedOrigin: string): Promise<string> {
  const authRes = await fetchRaw(frameUrl);
  expect(authRes.status).toBe(302);
  const cookie = cookieFrom(authRes, 'as_owner');
  const loc = authRes.headers.get('location')!;
  expect(new URL(loc, expectedOrigin).searchParams.get('__chk')).toBe('1');
  const hop = await fetchRaw(new URL(loc, expectedOrigin).toString(), { headers: { cookie } });
  expect(hop.status).toBe(302);
  expect(hop.headers.get('location')).toBe('/');
  return cookie;
}

beforeAll(async () => {
  const res = await fetchRaw(`${MAIN}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...ORIGIN },
    body: JSON.stringify({ username: 'admin', password: 'bootstrap-pass' }),
  });
  const boot = cookieFrom(res, 'as_session');
  await json(
    await fetchRaw(`${MAIN}/api/settings/password`, {
      method: 'PUT',
      headers: { cookie: boot, 'content-type': 'application/json', ...ORIGIN },
      body: JSON.stringify({ new_password: 'preview secret password' }),
    }),
    200,
  );
  session = await loginOwner();
  const t = await json(
    await api('/api/v1/tokens', {
      method: 'POST',
      auth: 'session',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'preview-test' }),
    }),
    201,
  );
  token = t.token;
});

describe('historical version preview', () => {
  it('lets the owner preview a historical HTML version without affecting live content, views, or WAE analytics', async () => {
    const created = await json(
      await api('/api/v1/artifacts?title=Release&visibility=public&indexable=true', {
        method: 'POST',
        headers: { 'content-type': 'text/html' },
        body: '<h1>Version One</h1>',
      }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${created.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>Version Two</h1>',
      }),
      200,
    );

    const pid = created.public_id;
    const shell = await api(`/s/${pid}?version=1`, { auth: 'session' });
    expect(shell.status).toBe(200);
    expect(shell.headers.get('cache-control')).toBe('private, no-store');
    expect(shell.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(shell.headers.get('link')).toContain(`<${content(pid, 1)}>; rel=preconnect`);

    const html = await shell.text();
    const match = html.match(/<script type="application\/json" id="viewer-init">([\s\S]*?)<\/script>/);
    expect(match).toBeTruthy();
    const init = JSON.parse(match![1]);
    expect(init.preview_version).toBe(1);
    expect(init.content_url).toBe(`${content(pid, 1)}/`);
    expect(init.artifact.current_version).toBe(2);
    expect(new URL(init.frame_url).origin).toBe(content(pid, 1));

    const v1Cookie = await authCookieFromFrameUrl(init.frame_url, content(pid, 1));
    const v1Res = await fetchRaw(`${content(pid, 1)}/`, {
      headers: { cookie: v1Cookie, 'user-agent': BROWSER_UA, 'sec-fetch-dest': 'iframe' },
    });
    expect(v1Res.status).toBe(200);
    expect(await v1Res.text()).toBe('<h1>Version One</h1>');
    expect(v1Res.headers.get('cache-control')).toBe('private, no-store');
    expect(v1Res.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');

    // Assert D1 view_count stays 0 BEFORE any unauthenticated live request runs.
    const dbRow = await env.DB.prepare('SELECT view_count FROM artifacts WHERE id = ?').bind(created.id).first<{ view_count: number }>();
    expect(dbRow?.view_count).toBe(0);

    // Verify WAE recordReferral / recordView / recordDownload are never invoked during preview.
    const { testEnv, points } = makeAnalyticsEnv();
    const waeShell = await callWorker(testEnv, `${MAIN}/s/${pid}?version=1`, {
      headers: { cookie: session, 'user-agent': BROWSER_UA, referer: 'https://external.example/post' },
    });
    expect(waeShell.res.status).toBe(200);
    await waeShell.res.arrayBuffer();
    await waeShell.flush();
    const waeView = await callWorker(testEnv, `${content(pid, 1)}/`, {
      headers: { cookie: v1Cookie, 'user-agent': BROWSER_UA, 'sec-fetch-dest': 'iframe', referer: 'https://external.example/post' },
    });
    expect(waeView.res.status).toBe(200);
    await waeView.res.arrayBuffer();
    await waeView.flush();
    const waeDl = await callWorker(testEnv, `${MAIN}/s/${pid}/download?version=1`, {
      headers: { cookie: session, 'user-agent': BROWSER_UA },
    });
    expect(waeDl.res.status).toBe(200);
    await waeDl.res.arrayBuffer();
    await waeDl.flush();
    expect(points).toEqual([]);

    // Live subdomain still serves v2.
    const liveRes = await fetchRaw(`${content(pid)}/`, { headers: { 'user-agent': BROWSER_UA } });
    expect(liveRes.status).toBe(200);
    expect(await liveRes.text()).toBe('<h1>Version Two</h1>');

    // Preview robots.txt disallows crawling for owners.
    const robots = await fetchRaw(`${content(pid, 1)}/robots.txt`, { headers: { cookie: v1Cookie } });
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain('Disallow: /');
  });

  it('serves root-relative assets from the pinned historical version for multi-file folders', async () => {
    const fd1 = new FormData();
    fd1.append('file', new File(['<script src="/app.js"></script><p>v1</p>'], 'index.html', { type: 'text/html' }));
    fd1.append('file', new File(['window.VER = "v1";'], 'app.js', { type: 'text/javascript' }));
    const created = await json(
      await api('/api/v1/artifacts?title=Multi&visibility=public', { method: 'POST', body: fd1 }),
      201,
    );

    const fd2 = new FormData();
    fd2.append('file', new File(['<script src="/app.js"></script><p>v2</p>'], 'index.html', { type: 'text/html' }));
    fd2.append('file', new File(['window.VER = "v2";'], 'app.js', { type: 'text/javascript' }));
    await json(await api(`/api/v1/artifacts/${created.id}/content`, { method: 'PUT', body: fd2 }), 200);

    const pid = created.public_id;
    const info = await json(await api(`/api/public/artifacts/${pid}?version=1`, { auth: 'session' }), 200);
    const v1Cookie = await authCookieFromFrameUrl(info.frame_url, content(pid, 1));

    const v1Html = await fetchRaw(`${content(pid, 1)}/`, { headers: { cookie: v1Cookie } });
    expect(await v1Html.text()).toContain('<p>v1</p>');
    const v1Js = await fetchRaw(`${content(pid, 1)}/app.js`, { headers: { cookie: v1Cookie } });
    expect(await v1Js.text()).toBe('window.VER = "v1";');

    // Live serves v2's asset.
    const liveJs = await fetchRaw(`${content(pid)}/app.js`);
    expect(await liveJs.text()).toBe('window.VER = "v2";');

    // Owner downloading ?version=1 receives a ZIP of v1's files without emitting WAE download events.
    const { testEnv, points } = makeAnalyticsEnv();
    const { res: dl, flush: flushDl } = await callWorker(testEnv, `${MAIN}/s/${pid}/download?version=1`, {
      headers: { cookie: session, 'user-agent': BROWSER_UA },
    });
    expect(dl.status).toBe(200);
    const files = unzipSync(new Uint8Array(await dl.arrayBuffer()));
    await flushDl();
    expect(strFromU8(files['app.js'])).toBe('window.VER = "v1";');
    expect(points).toEqual([]);
  });

  it('preserves historical version kind and entry when v1 is Markdown and v2 is HTML', async () => {
    const created = await json(
      await api('/api/v1/artifacts?title=Doc&visibility=private', {
        method: 'POST',
        headers: { 'content-type': 'text/markdown' },
        body: '# Historical Markdown\n',
      }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${created.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>New HTML</h1>',
      }),
      200,
    );

    const pid = created.public_id;
    const info = await json(await api(`/api/public/artifacts/${pid}?version=1`, { auth: 'session' }), 200);
    expect(info.download.kind).toBe('markdown');
    const v1Cookie = await authCookieFromFrameUrl(info.frame_url, content(pid, 1));

    // Browser page load renders the Markdown reader for v1.
    const mdPage = await fetchRaw(`${content(pid, 1)}/`, {
      headers: { cookie: v1Cookie, 'sec-fetch-dest': 'iframe', accept: 'text/html' },
    });
    expect(mdPage.status).toBe(200);
    expect(mdPage.headers.get('content-type')).toContain('text/html');
    expect(await mdPage.text()).toContain('# Historical Markdown');

    // Owner source download returns the raw v1 markdown file.
    const dl = await api(`/s/${pid}/download?version=1`, { auth: 'session' });
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe('# Historical Markdown\n');
  });

  it('supports subdirectory entry redirects, spa_fallback, and legacy rows with NULL entry/kind', async () => {
    // Subdirectory entry in v1, root entry in v2.
    const subFd1 = new FormData();
    subFd1.append('file', new File(['<h1>Nested v1</h1>'], 'docs/index.html', { type: 'text/html' }), 'docs/index.html');
    subFd1.append('file', new File(['<p>root</p>'], 'root.txt', { type: 'text/plain' }), 'root.txt');
    const sub = await json(
      await api('/api/v1/artifacts?title=Subdir&visibility=private&entry=docs/index.html', { method: 'POST', body: subFd1 }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${sub.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>Root v2</h1>',
      }),
      200,
    );
    const subInfo = await json(await api(`/api/public/artifacts/${sub.public_id}?version=1`, { auth: 'session' }), 200);
    const subCookie = await authCookieFromFrameUrl(subInfo.frame_url, content(sub.public_id, 1));
    const subRoot = await fetchRaw(`${content(sub.public_id, 1)}/`, { headers: { cookie: subCookie } });
    expect(subRoot.status).toBe(302);
    expect(subRoot.headers.get('location')).toBe('/docs/index.html');
    const subPage = await fetchRaw(`${content(sub.public_id, 1)}/docs/index.html`, { headers: { cookie: subCookie } });
    expect(subPage.status).toBe(200);
    expect(await subPage.text()).toBe('<h1>Nested v1</h1>');

    // spa_fallback on historical version.
    const spaFd1 = new FormData();
    spaFd1.append('file', new File(['<h1>SPA v1</h1>'], 'index.html', { type: 'text/html' }));
    spaFd1.append('file', new File(['console.log(1);'], 'app.js', { type: 'text/javascript' }));
    const spa = await json(
      await api('/api/v1/artifacts?title=SpaApp&visibility=public&spa_fallback=true', { method: 'POST', body: spaFd1 }),
      201,
    );
    const spaFd2 = new FormData();
    spaFd2.append('file', new File(['<h1>SPA v2</h1>'], 'index.html', { type: 'text/html' }));
    spaFd2.append('file', new File(['console.log(2);'], 'app.js', { type: 'text/javascript' }));
    await json(await api(`/api/v1/artifacts/${spa.id}/content`, { method: 'PUT', body: spaFd2 }), 200);
    const spaInfo = await json(await api(`/api/public/artifacts/${spa.public_id}?version=1`, { auth: 'session' }), 200);
    const spaCookie = await authCookieFromFrameUrl(spaInfo.frame_url, content(spa.public_id, 1));
    const spaRoute = await fetchRaw(`${content(spa.public_id, 1)}/nested/client/route`, {
      headers: { cookie: spaCookie, accept: 'text/html' },
    });
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toBe('<h1>SPA v1</h1>');
    expect(spaRoute.headers.get('cache-control')).toBe('private, no-store');
    expect(spaRoute.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');

    // Legacy version row with NULL entry and NULL kind falls back to artifact_files, and 404s if artifact_files is empty.
    const legacy = await json(
      await api('/api/v1/artifacts?title=Legacy&visibility=private', {
        method: 'POST',
        headers: { 'content-type': 'text/markdown' },
        body: '# Legacy v1\n',
      }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${legacy.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>Live v2</h1>',
      }),
      200,
    );
    await env.DB.prepare('UPDATE artifact_versions SET entry = NULL, kind = NULL WHERE artifact_id = ? AND version = 1').bind(legacy.id).run();
    const legacyInfo = await json(await api(`/api/public/artifacts/${legacy.public_id}?version=1`, { auth: 'session' }), 200);
    expect(legacyInfo.download.kind).toBe('markdown');
    const legacyCookie = await authCookieFromFrameUrl(legacyInfo.frame_url, content(legacy.public_id, 1));
    const legacyRes = await fetchRaw(`${content(legacy.public_id, 1)}/`, {
      headers: { cookie: legacyCookie, 'sec-fetch-dest': 'iframe', accept: 'text/html' },
    });
    expect(legacyRes.status).toBe(200);
    expect(await legacyRes.text()).toContain('# Legacy v1');

    // Empty artifact_files on a legacy NULL entry/kind row must return 404.
    await env.DB.prepare('DELETE FROM artifact_files WHERE artifact_id = ? AND version = 1').bind(legacy.id).run();
    expect((await api(`/api/public/artifacts/${legacy.public_id}?version=1`, { auth: 'session' })).status).toBe(404);
    expect((await fetchRaw(`${content(legacy.public_id, 1)}/`, { headers: { cookie: legacyCookie } })).status).toBe(404);
  });

  it('strips ?pwd= on password-protected preview hosts while preserving it for public artifacts', async () => {
    const pwdArt = await json(
      await api('/api/v1/artifacts?title=Secret&visibility=password', {
        method: 'POST',
        headers: { 'content-type': 'text/html' },
        body: '<h1>Secret v1</h1>',
      }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${pwdArt.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>Secret v2</h1>',
      }),
      200,
    );
    const pwdInfo = await json(await api(`/api/public/artifacts/${pwdArt.public_id}?version=1`, { auth: 'session' }), 200);
    const pwdCookie = await authCookieFromFrameUrl(pwdInfo.frame_url, content(pwdArt.public_id, 1));

    const stripDirect = await fetchRaw(`${content(pwdArt.public_id, 1)}/?pwd=${encodeURIComponent(pwdArt.password)}&keep=1`, {
      headers: { cookie: pwdCookie },
    });
    expect(stripDirect.status).toBe(302);
    expect(stripDirect.headers.get('location')).toBe('/?keep=1');

    const stripChk = await fetchRaw(`${content(pwdArt.public_id, 1)}/?__chk=1&pwd=${encodeURIComponent(pwdArt.password)}&keep=1`, {
      headers: { cookie: pwdCookie },
    });
    expect(stripChk.status).toBe(302);
    expect(stripChk.headers.get('location')).toBe('/?keep=1');

    const stripLang = await fetchRaw(`${content(pwdArt.public_id, 1)}/?__lang=en&pwd=${encodeURIComponent(pwdArt.password)}&keep=1`, {
      headers: { cookie: pwdCookie },
    });
    expect(stripLang.status).toBe(302);
    expect(stripLang.headers.get('location')).toBe('/?keep=1');

    // Public artifacts may use ?pwd= for their own query params.
    const pubArt = await json(
      await api('/api/v1/artifacts?title=PublicPwd&visibility=public', {
        method: 'POST',
        headers: { 'content-type': 'text/html' },
        body: '<h1>Public v1</h1>',
      }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${pubArt.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>Public v2</h1>',
      }),
      200,
    );
    const pubInfo = await json(await api(`/api/public/artifacts/${pubArt.public_id}?version=1`, { auth: 'session' }), 200);
    const pubCookie = await authCookieFromFrameUrl(pubInfo.frame_url, content(pubArt.public_id, 1));

    const keepDirect = await fetchRaw(`${content(pubArt.public_id, 1)}/?pwd=userval`, { headers: { cookie: pubCookie } });
    expect(keepDirect.status).toBe(200);
    expect(await keepDirect.text()).toBe('<h1>Public v1</h1>');

    const keepChk = await fetchRaw(`${content(pubArt.public_id, 1)}/?__chk=1&pwd=userval`, { headers: { cookie: pubCookie } });
    expect(keepChk.status).toBe(302);
    expect(keepChk.headers.get('location')).toBe('/?pwd=userval');

    const keepLang = await fetchRaw(`${content(pubArt.public_id, 1)}/?__lang=en&pwd=userval`, { headers: { cookie: pubCookie } });
    expect(keepLang.status).toBe(302);
    expect(keepLang.headers.get('location')).toBe('/?pwd=userval');
  });

  it('strictly blocks non-owners, avoids D1 lookups and existence oracles, and rejects malformed ?version= queries', async () => {
    const created = await json(
      await api('/api/v1/artifacts?title=PublicDoc&visibility=public', {
        method: 'POST',
        headers: { 'content-type': 'text/html' },
        body: '<h1>v1 secret draft</h1>',
      }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${created.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>v2 public</h1>',
      }),
      200,
    );
    const pwdArt = await json(
      await api('/api/v1/artifacts?title=PwdDoc&visibility=password', {
        method: 'POST',
        headers: { 'content-type': 'text/html' },
        body: '<h1>pwd v1</h1>',
      }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${pwdArt.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>pwd v2</h1>',
      }),
      200,
    );

    const pid = created.public_id;
    const pwdPid = pwdArt.public_id;
    const missingPid = '00000000-0000-4000-8000-000000000000';

    // Enable visitor downloads temporarily so we can mint a real live download token and verify it is rejected on ?version=1.
    await json(
      await api('/api/settings', {
        method: 'PATCH',
        auth: 'session',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ visitor_download_enabled: true }),
      }),
      200,
    );
    try {
      const dlTokenRes = await json(
        await fetchRaw(`${MAIN}/api/public/artifacts/${pwdPid}/download-token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: pwdArt.password }),
        }),
        200,
      );
      const liveDl = await fetchRaw(`${MAIN}/s/${pwdPid}/download?token=${encodeURIComponent(dlTokenRes.token)}`);
      expect(liveDl.status).toBe(200);

      // Non-owner gets 404 everywhere for version previews — including current_version, unlock, download-token, live download token, and HEAD.
      expect((await fetchRaw(`${MAIN}/s/${pid}?version=1`)).status).toBe(404);
      expect((await fetchRaw(`${MAIN}/s/${pid}?version=2`)).status).toBe(404);
      expect((await fetchRaw(`${MAIN}/api/public/artifacts/${pid}?version=1`)).status).toBe(404);
      expect((await fetchRaw(`${MAIN}/api/public/artifacts/${pid}?version=2`)).status).toBe(404);
      expect(
        (
          await fetchRaw(`${MAIN}/api/public/artifacts/${pwdPid}/unlock?version=1`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code: pwdArt.password }),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await fetchRaw(`${MAIN}/api/public/artifacts/${pwdPid}/download-token?version=1`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code: pwdArt.password }),
          })
        ).status,
      ).toBe(404);
      expect((await fetchRaw(`${MAIN}/s/${pid}/download?version=1`)).status).toBe(404);
      expect((await fetchRaw(`${MAIN}/s/${pwdPid}/download?version=1&token=${encodeURIComponent(dlTokenRes.token)}`)).status).toBe(404);
      expect((await fetchRaw(`${MAIN}/s/${pid}?version=1`, { method: 'HEAD' })).status).toBe(404);
      expect((await fetchRaw(`${MAIN}/api/public/artifacts/${pid}?version=1`, { method: 'HEAD' })).status).toBe(404);
      expect((await fetchRaw(`${MAIN}/s/${pid}/download?version=1`, { method: 'HEAD' })).status).toBe(404);
      expect((await fetchRaw(`${content(pid, 1)}/`, { method: 'HEAD' })).status).toBe(404);
      expect((await fetchRaw(`${content(pid, 1)}/`)).status).toBe(404);
      expect((await fetchRaw(`${content(pid, 1)}/robots.txt`)).status).toBe(404);
      expect((await fetchRaw(`${content(pid, 1)}/__share/unlock`, { method: 'POST' })).status).toBe(404);
    } finally {
      await json(
        await api('/api/settings', {
          method: 'PATCH',
          auth: 'session',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ visitor_download_enabled: false }),
        }),
        200,
      );
    }

    // Owner HEAD requests succeed on preview content and download routes.
    const ownerInfo = await json(await api(`/api/public/artifacts/${pid}?version=1`, { auth: 'session' }), 200);
    const ownerV1Cookie = await authCookieFromFrameUrl(ownerInfo.frame_url, content(pid, 1));
    expect((await fetchRaw(`${content(pid, 1)}/`, { method: 'HEAD', headers: { cookie: ownerV1Cookie } })).status).toBe(200);
    expect((await api(`/s/${pid}/download?version=1`, { method: 'HEAD', auth: 'session' })).status).toBe(200);

    // Byte-equal 404 oracle check across existing vs nonexistent UUID on the preview host.
    for (const [path, method] of [
      ['/', 'GET'],
      ['/?__chk=1', 'GET'],
      ['/?__proof=1', 'GET'],
      ['/?pwd=secret', 'GET'],
      ['/?__lang=en', 'GET'],
      ['/robots.txt', 'GET'],
      ['/__share/unlock', 'POST'],
    ] as const) {
      const existing = await fetchRaw(`${content(pid, 1)}${path}`, { method });
      const missing = await fetchRaw(`${content(missingPid, 1)}${path}`, { method });
      expect(existing.status, path).toBe(404);
      expect(missing.status, path).toBe(404);
      const existingBody = await existing.text();
      const missingBody = await missing.text();
      if (path === '/__share/unlock') {
        expect(existingBody, path).toBe(missingBody);
      } else {
        expect(existingBody.replaceAll(pid, '<ID>'), path).toBe(missingBody.replaceAll(missingPid, '<ID>'));
      }
    }

    // Unauthenticated preview requests short-circuit before hitting D1.
    let dbPrepares = 0;
    const countedEnv: Env = {
      ...(env as unknown as Env),
      DB: new Proxy(env.DB, {
        get(target, prop, receiver) {
          if (prop === 'prepare') {
            return (...args: Parameters<D1Database['prepare']>) => {
              dbPrepares++;
              return target.prepare(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    };
    const r1 = await callWorker(countedEnv, `${content(pid, 1)}/`);
    expect(r1.res.status).toBe(404);
    await r1.flush();
    const r2 = await callWorker(countedEnv, `${MAIN}/api/public/artifacts/${pid}?version=1`);
    expect(r2.res.status).toBe(404);
    await r2.flush();
    const r3 = await callWorker(countedEnv, `${MAIN}/s/${pid}?version=1`);
    expect(r3.res.status).toBe(404);
    await r3.flush();
    expect(dbPrepares).toBe(0);

    // Empty, repeated, leading-zero, 10-digit, negative, non-numeric, and nonexistent ?version= return 404 even for owners.
    const malformedQueries = [
      'version=',
      'version=0',
      'version=-1',
      'version=01',
      'version=abc',
      'version=1000000000',
      'version=1&version=2',
      'version=1&version=1',
      'version=1&version=invalid',
    ];
    for (const q of [...malformedQueries, 'version=99']) {
      expect((await api(`/api/public/artifacts/${pid}?${q}`, { auth: 'session' })).status, q).toBe(404);
      const shellRes = await api(`/s/${pid}?${q}`, { auth: 'session' });
      expect(shellRes.status, q).toBe(404);
      expect(await shellRes.text(), q).not.toContain('id="viewer-init"');
      expect((await api(`/s/${pid}/download?${q}`, { auth: 'session' })).status, q).toBe(404);
    }
    for (const q of malformedQueries) {
      const handoff = await api(`/handoff?id=${pid}&${q}&next=/`, { auth: 'session' });
      expect(handoff.status, q).toBe(302);
      expect(handoff.headers.get('location'), q).toBe('/#/');
    }
  });

  it('enforces cross-version isolation, single-use ticket nonces, auth boundaries, link regeneration, and session revocation', async () => {
    const created = await json(
      await api('/api/v1/artifacts?title=Isolated&visibility=public', {
        method: 'POST',
        headers: { 'content-type': 'text/html' },
        body: '<h1>v1</h1>',
      }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${created.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>v2</h1>',
      }),
      200,
    );

    const pid = created.public_id;

    // Cross-version ticket and cookie isolation + single-use nonce replay.
    const v1Info = await json(await api(`/api/public/artifacts/${pid}?version=1`, { auth: 'session' }), 200);
    const v1Ticket = new URL(v1Info.frame_url).searchParams.get('ticket')!;
    expect((await fetchRaw(`${content(pid)}/__share/auth?ticket=${encodeURIComponent(v1Ticket)}&next=/`)).status).toBe(403);
    expect((await fetchRaw(`${content(pid, 2)}/__share/auth?ticket=${encodeURIComponent(v1Ticket)}&next=/`)).status).toBe(403);

    const v1Cookie = await authCookieFromFrameUrl(v1Info.frame_url, content(pid, 1));
    // Replaying the same ticket nonce must be rejected with 403 and no Set-Cookie.
    const replay = await fetchRaw(v1Info.frame_url);
    expect(replay.status).toBe(403);
    expect(replay.headers.getSetCookie()).toEqual([]);

    expect((await fetchRaw(`${content(pid, 2)}/`, { headers: { cookie: v1Cookie } })).status).toBe(404);
    const liveInfo = await json(await api(`/api/public/artifacts/${pid}`, { auth: 'session' }), 200);
    const liveCookie = await authCookieFromFrameUrl(liveInfo.frame_url, content(pid));
    expect((await fetchRaw(`${content(pid, 1)}/`, { headers: { cookie: liveCookie } })).status).toBe(404);

    // API Bearer tokens cannot access owner preview endpoints or /handoff.
    expect((await api(`/s/${pid}?version=1`, { auth: 'token' })).status).toBe(404);
    expect((await api(`/api/public/artifacts/${pid}?version=1`, { auth: 'token' })).status).toBe(404);
    expect((await api(`/s/${pid}/download?version=1`, { auth: 'token' })).status).toBe(404);
    const tokenHandoff = await api(`/handoff?id=${pid}&version=1&next=/`, { auth: 'token' });
    expect(tokenHandoff.status).toBe(302);
    expect(tokenHandoff.headers.get('location')).toContain('/#/login');

    // Live bootstrap sessions cannot access owner preview endpoints, /handoff, or content-host owner cookies.
    const bootRaw = 'bootstrap-preview-test-token-0123456789';
    const bootSid = await sha256Hex(bootRaw);
    const t = now();
    await env.DB.prepare('INSERT INTO sessions (id, method, created_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(bootSid, 'bootstrap', t, t + 3600, 'test', '127.0.0.1')
      .run();
    const bootCookie = `__Host-as_session=${bootRaw}`;
    expect((await api(`/s/${pid}?version=1`, { auth: 'session', sessionCookie: bootCookie })).status).toBe(404);
    expect((await api(`/api/public/artifacts/${pid}?version=1`, { auth: 'session', sessionCookie: bootCookie })).status).toBe(404);
    expect((await api(`/s/${pid}/download?version=1`, { auth: 'session', sessionCookie: bootCookie })).status).toBe(404);
    const bootHandoff = await api(`/handoff?id=${pid}&version=1&next=/`, { auth: 'session', sessionCookie: bootCookie });
    expect(bootHandoff.status).toBe(302);
    expect(bootHandoff.headers.get('location')).toBe('/#/setup');
    const bootOwnerClaim = await signPayload(env.SECRET_KEY, { k: 'owner', id: pid, sid: bootSid, exp: t + 3600, v: 1 });
    expect((await fetchRaw(`${content(pid, 1)}/`, { headers: { cookie: `__Host-as_owner=${bootOwnerClaim}` } })).status).toBe(404);

    // Regenerating the share link immediately invalidates the old preview host.
    expect((await fetchRaw(`${content(pid, 1)}/`, { headers: { cookie: v1Cookie } })).status).toBe(200);
    const regen = await json(await api(`/api/v1/artifacts/${created.id}/regenerate-link`, { method: 'POST' }), 200);
    const newPid = regen.public_id;
    expect(newPid).not.toBe(pid);
    expect((await fetchRaw(`${content(pid, 1)}/`, { headers: { cookie: v1Cookie } })).status).toBe(404);
    expect((await api(`/api/public/artifacts/${pid}?version=1`, { auth: 'session' })).status).toBe(404);

    // Session logout immediately revokes active preview cookies bound to that session.
    const sessionA = await loginOwner();
    const infoA = await json(await api(`/api/public/artifacts/${newPid}?version=1`, { auth: 'session', sessionCookie: sessionA }), 200);
    const cookieA = await authCookieFromFrameUrl(infoA.frame_url, content(newPid, 1));
    expect((await fetchRaw(`${content(newPid, 1)}/`, { headers: { cookie: cookieA } })).status).toBe(200);
    await json(await api('/api/auth/logout', { method: 'POST', auth: 'session', sessionCookie: sessionA }), 200);
    expect((await fetchRaw(`${content(newPid, 1)}/`, { headers: { cookie: cookieA } })).status).toBe(404);
    expect((await api(`/api/public/artifacts/${newPid}?version=1`, { auth: 'session', sessionCookie: sessionA })).status).toBe(404);

    // logout-all immediately revokes every session's preview cookies.
    const sessionB = await loginOwner();
    const infoB = await json(await api(`/api/public/artifacts/${newPid}?version=1`, { auth: 'session', sessionCookie: sessionB }), 200);
    const cookieB = await authCookieFromFrameUrl(infoB.frame_url, content(newPid, 1));
    expect((await fetchRaw(`${content(newPid, 1)}/`, { headers: { cookie: cookieB } })).status).toBe(200);
    await json(await api('/api/auth/logout-all', { method: 'POST', auth: 'session', sessionCookie: sessionB }), 200);
    expect((await fetchRaw(`${content(newPid, 1)}/`, { headers: { cookie: cookieB } })).status).toBe(404);

    // Restore module session for subsequent tests.
    session = await loginOwner();
  });

  it('rejects non-ready version statuses (uploading, aborted, retiring, retired, purged) and soft-deleted artifacts', async () => {
    const created = await json(
      await api('/api/v1/artifacts?title=Lifecycle&visibility=private', {
        method: 'POST',
        headers: { 'content-type': 'text/html' },
        body: '<h1>v1</h1>',
      }),
      201,
    );
    for (const v of [2, 3, 4, 5]) {
      await json(
        await api(`/api/v1/artifacts/${created.id}/content`, {
          method: 'PUT',
          headers: { 'content-type': 'text/html' },
          body: `<h1>v${v}</h1>`,
        }),
        200,
      );
    }
    // v6: uploading (uncommitted)
    const uploading = await json(
      await api('/api/v1/uploads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ artifact_id: created.id }),
      }),
      201,
    );
    expect(uploading.version).toBe(6);

    // v7: aborted
    const toAbort = await json(
      await api('/api/v1/uploads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ artifact_id: created.id }),
      }),
      201,
    );
    expect(toAbort.version).toBe(7);
    expect((await api(`/api/v1/uploads/${toAbort.upload_id}`, { method: 'DELETE' })).status).toBe(204);

    const pid = created.public_id;
    // Mint valid owner cookies while v1..v4 are still ready.
    const cookies = new Map<number, string>();
    for (const v of [1, 2, 3, 4]) {
      const info = await json(await api(`/api/public/artifacts/${pid}?version=${v}`, { auth: 'session' }), 200);
      cookies.set(v, await authCookieFromFrameUrl(info.frame_url, content(pid, v)));
    }

    await env.DB.batch([
      env.DB.prepare("UPDATE artifact_versions SET status = 'retiring' WHERE artifact_id = ? AND version = 2").bind(created.id),
      env.DB.prepare("UPDATE artifact_versions SET status = 'retired' WHERE artifact_id = ? AND version = 3").bind(created.id),
      env.DB.prepare("UPDATE artifact_versions SET status = 'purged' WHERE artifact_id = ? AND version = 4").bind(created.id),
    ]);

    for (const v of [2, 3, 4, 6, 7]) {
      expect((await api(`/api/public/artifacts/${pid}?version=${v}`, { auth: 'session' })).status, `api v${v}`).toBe(404);
      expect((await api(`/s/${pid}?version=${v}`, { auth: 'session' })).status, `shell v${v}`).toBe(404);
      expect((await api(`/s/${pid}/download?version=${v}`, { auth: 'session' })).status, `dl v${v}`).toBe(404);
      const handoff = await api(`/handoff?id=${pid}&version=${v}&next=/`, { auth: 'session' });
      expect(handoff.status, `handoff v${v}`).toBe(302);
      expect(handoff.headers.get('location'), `handoff loc v${v}`).toBe(`/#/a/${created.id}`);
      const c = cookies.get(v);
      expect((await fetchRaw(`${content(pid, v)}/`, c ? { headers: { cookie: c } } : {})).status, `host v${v}`).toBe(404);
    }

    // v1 still works until the artifact is soft-deleted.
    const v1Cookie = cookies.get(1)!;
    expect((await fetchRaw(`${content(pid, 1)}/`, { headers: { cookie: v1Cookie } })).status).toBe(200);
    expect((await api(`/api/v1/artifacts/${created.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await api(`/api/public/artifacts/${pid}?version=1`, { auth: 'session' })).status).toBe(404);
    expect((await api(`/s/${pid}?version=1`, { auth: 'session' })).status).toBe(404);
    expect((await api(`/s/${pid}/download?version=1`, { auth: 'session' })).status).toBe(404);
    expect((await fetchRaw(`${content(pid, 1)}/`, { headers: { cookie: v1Cookie } })).status).toBe(404);
    const deletedHandoff = await api(`/handoff?id=${pid}&version=1&next=/`, { auth: 'session' });
    expect(deletedHandoff.status).toBe(302);
    expect(deletedHandoff.headers.get('location')).toBe('/#/');
  });

  it('supports version-aware /handoff redirects for unauthenticated and owner callers', async () => {
    const created = await json(
      await api('/api/v1/artifacts?title=Handoff&visibility=private', {
        method: 'POST',
        headers: { 'content-type': 'text/html' },
        body: '<h1>v1</h1>',
      }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${created.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>v2</h1>',
      }),
      200,
    );

    const pid = created.public_id;
    // Unauthenticated caller preserves version in login next URL.
    const anon = await fetchRaw(`${MAIN}/handoff?id=${pid}&version=1&next=/`);
    expect(anon.status).toBe(302);
    expect(anon.headers.get('location')).toContain('version%3D1');

    // Authenticated owner is redirected to v1's content host auth endpoint.
    const ownerHandoff = await api(`/handoff?id=${pid}&version=1&next=/`, { auth: 'session' });
    expect(ownerHandoff.status).toBe(302);
    const loc = new URL(ownerHandoff.headers.get('location')!);
    expect(loc.origin).toBe(content(pid, 1));
    expect(loc.pathname).toBe('/__share/auth');

    // Nonexistent version redirects back to the artifact detail page.
    const missing = await api(`/handoff?id=${pid}&version=99&next=/`, { auth: 'session' });
    expect(missing.status).toBe(302);
    expect(missing.headers.get('location')).toBe(`/#/a/${created.id}`);
  });

  it('matches activate entry selection when previewing historical versions (patched entry kept if present, else version entry)', async () => {
    // (a) v1 has index.html + about.html (v1 entry=index.html); v2 uploaded and admin patches entry=about.html.
    // Both previewing v1 and activating v1 must serve v1's about.html.
    const fd1 = new FormData();
    fd1.append('file', new File(['<h1>Index v1</h1>'], 'index.html', { type: 'text/html' }));
    fd1.append('file', new File(['<h1>About v1</h1>'], 'about.html', { type: 'text/html' }));
    const a = await json(
      await api('/api/v1/artifacts?title=EntryParityKeep&visibility=public', { method: 'POST', body: fd1 }),
      201,
    );
    expect(a.entry).toBe('index.html');

    const fd2 = new FormData();
    fd2.append('file', new File(['<h1>Index v2</h1>'], 'index.html', { type: 'text/html' }));
    fd2.append('file', new File(['<h1>About v2</h1>'], 'about.html', { type: 'text/html' }));
    await json(await api(`/api/v1/artifacts/${a.id}/content`, { method: 'PUT', body: fd2 }), 200);
    const patched = await json(
      await api(`/api/v1/artifacts/${a.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entry: 'about.html' }),
      }),
      200,
    );
    expect(patched.entry).toBe('about.html');

    const infoA = await json(await api(`/api/public/artifacts/${a.public_id}?version=1`, { auth: 'session' }), 200);
    const cookieA = await authCookieFromFrameUrl(infoA.frame_url, content(a.public_id, 1));
    const previewA = await fetchRaw(`${content(a.public_id, 1)}/`, { headers: { cookie: cookieA } });
    expect(previewA.status).toBe(200);
    expect(await previewA.text()).toBe('<h1>About v1</h1>');

    // resolveReadyVersion itself follows the same rule using a single-row point lookup (not listing all files).
    const rowA = (await env.DB.prepare('SELECT * FROM artifacts WHERE id = ?').bind(a.id).first<ArtifactRow>())!;
    const resolvedA = await resolveReadyVersion(env as unknown as Env, rowA, 1);
    expect(resolvedA?.entry).toBe('about.html');

    const activatedA = await json(await api(`/api/v1/artifacts/${a.id}/versions/1/activate`, { method: 'POST' }), 200);
    expect(activatedA.entry).toBe('about.html');
    const liveA = await fetchRaw(`${content(a.public_id)}/`);
    expect(liveA.status).toBe(200);
    expect(await liveA.text()).toBe('<h1>About v1</h1>');

    // (b) v1 has only index.html; v2 has index.html + about.html with entry=about.html.
    // Because about.html does not exist in v1, both previewing v1 and activating v1 must fall back to index.html.
    const b = await json(
      await api('/api/v1/artifacts?title=EntryParityFallback&visibility=public', {
        method: 'POST',
        headers: { 'content-type': 'text/html' },
        body: '<h1>Only Index v1</h1>',
      }),
      201,
    );
    const bFd2 = new FormData();
    bFd2.append('file', new File(['<h1>Index v2</h1>'], 'index.html', { type: 'text/html' }));
    bFd2.append('file', new File(['<h1>About v2</h1>'], 'about.html', { type: 'text/html' }));
    const bV2 = await json(
      await api(`/api/v1/artifacts/${b.id}/content?entry=about.html`, { method: 'PUT', body: bFd2 }),
      200,
    );
    expect(bV2.entry).toBe('about.html');

    const infoB = await json(await api(`/api/public/artifacts/${b.public_id}?version=1`, { auth: 'session' }), 200);
    expect(infoB.download.kind).toBe('html');
    const cookieB = await authCookieFromFrameUrl(infoB.frame_url, content(b.public_id, 1));
    const previewB = await fetchRaw(`${content(b.public_id, 1)}/`, { headers: { cookie: cookieB } });
    expect(previewB.status).toBe(200);
    expect(await previewB.text()).toBe('<h1>Only Index v1</h1>');

    const rowB = (await env.DB.prepare('SELECT * FROM artifacts WHERE id = ?').bind(b.id).first<ArtifactRow>())!;
    const resolvedB = await resolveReadyVersion(env as unknown as Env, rowB, 1);
    expect(resolvedB?.entry).toBe('index.html');
    expect(resolvedB?.kind).toBe('html');

    const activatedB = await json(await api(`/api/v1/artifacts/${b.id}/versions/1/activate`, { method: 'POST' }), 200);
    expect(activatedB.entry).toBe('index.html');
    const liveB = await fetchRaw(`${content(b.public_id)}/`);
    expect(liveB.status).toBe(200);
    expect(await liveB.text()).toBe('<h1>Only Index v1</h1>');
  });

  it('uses a single artifacts+artifact_versions JOIN on preview requests in parallel with session check and without TTL caching', async () => {
    const fd1 = new FormData();
    fd1.append('file', new File(['<script src="/app.js"></script><p>v1</p>'], 'index.html', { type: 'text/html' }));
    fd1.append('file', new File(['window.VER = 1;'], 'app.js', { type: 'text/javascript' }));
    const created = await json(
      await api('/api/v1/artifacts?title=SingleJoin&visibility=public', { method: 'POST', body: fd1 }),
      201,
    );
    const fd2 = new FormData();
    fd2.append('file', new File(['<script src="/app.js"></script><p>v2</p>'], 'index.html', { type: 'text/html' }));
    fd2.append('file', new File(['window.VER = 2;'], 'app.js', { type: 'text/javascript' }));
    await json(await api(`/api/v1/artifacts/${created.id}/content`, { method: 'PUT', body: fd2 }), 200);

    const pid = created.public_id;
    const info = await json(await api(`/api/public/artifacts/${pid}?version=1`, { auth: 'session' }), 200);
    const v1Cookie = await authCookieFromFrameUrl(info.frame_url, content(pid, 1));

    const queries: string[] = [];
    let releaseJoin!: () => void;
    const joinGate = new Promise<void>((r) => { releaseJoin = r; });
    let joinStarted = false;
    let sessionStartedWhileJoinPending = false;
    let gateNextJoin = true;

    const interceptFirst = (
      targetStmt: D1PreparedStatement,
      hook: (run: () => Promise<unknown>) => Promise<unknown>,
    ): D1PreparedStatement =>
      new Proxy(targetStmt, {
        get(target, prop, receiver) {
          if (prop === 'bind') return (...args: unknown[]) => interceptFirst(target.bind(...args), hook);
          if (prop === 'first') return (col?: string) => hook(() => (col === undefined ? target.first() : target.first(col)));
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

    const spyEnv: Env = {
      ...(env as unknown as Env),
      DB: new Proxy(env.DB, {
        get(target, prop, receiver) {
          if (prop === 'prepare') {
            return (sql: string) => {
              queries.push(sql);
              const stmt = target.prepare(sql);
              if (gateNextJoin && sql.includes('LEFT JOIN artifact_versions')) {
                gateNextJoin = false;
                return interceptFirst(stmt, async (run) => {
                  joinStarted = true;
                  await joinGate;
                  return run();
                });
              }
              if (sql.includes('FROM sessions WHERE id')) {
                return interceptFirst(stmt, async (run) => {
                  if (joinStarted) sessionStartedWhileJoinPending = true;
                  releaseJoin();
                  return run();
                });
              }
              return stmt;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    };

    // Preview subresource request executes 1 joined artifacts+artifact_versions query in parallel with 1 sessions query.
    const subRes = await callWorker(spyEnv, `${content(pid, 1)}/app.js`, { headers: { cookie: v1Cookie } });
    expect(subRes.res.status).toBe(200);
    expect(await subRes.res.text()).toBe('window.VER = 1;');
    await subRes.flush();

    expect(sessionStartedWhileJoinPending).toBe(true);
    const artifactOrVersionQueries = queries.filter((sql) => sql.includes('FROM artifacts') || sql.includes('FROM artifact_versions'));
    expect(artifactOrVersionQueries).toHaveLength(1);
    expect(artifactOrVersionQueries[0]).toMatch(/LEFT JOIN artifact_versions/i);
    expect(queries.filter((sql) => sql.includes('FROM sessions'))).toHaveLength(1);
    expect(queries).toHaveLength(2);

    // /api/public/artifacts/:pid?version=1 also uses the single JOIN in viewable() rather than separate artifacts + artifact_versions queries.
    queries.length = 0;
    const metaRes = await callWorker(spyEnv, `${MAIN}/api/public/artifacts/${pid}?version=1`, {
      headers: { cookie: session, ...ORIGIN },
    });
    expect(metaRes.res.status).toBe(200);
    const metaBody = await metaRes.res.json() as { preview_version: number; artifact: { current_version: number } };
    await metaRes.flush();
    expect(metaBody.preview_version).toBe(1);
    expect(metaBody.artifact.current_version).toBe(2);
    const viewableArtifactQueries = queries.filter((sql) => sql.includes('FROM artifacts'));
    expect(viewableArtifactQueries).toHaveLength(1);
    expect(viewableArtifactQueries[0]).toMatch(/LEFT JOIN artifact_versions/i);

    // Zero TTL cache: retiring v1 immediately returns 404 on the next preview request.
    await env.DB.prepare("UPDATE artifact_versions SET status = 'purged' WHERE artifact_id = ? AND version = 1").bind(created.id).run();
    const afterPurge = await callWorker(spyEnv, `${content(pid, 1)}/app.js`, { headers: { cookie: v1Cookie } });
    expect(afterPurge.res.status).toBe(404);
    await afterPurge.res.arrayBuffer();
    await afterPurge.flush();
  });

  it('returns version-pinned preview_url for every ready version and updates it on link regeneration', async () => {
    const created = await json(
      await api('/api/v1/artifacts?title=VersionsPreviewUrl&visibility=public', {
        method: 'POST',
        headers: { 'content-type': 'text/html' },
        body: '<h1>v1 body</h1>',
      }),
      201,
    );
    await json(
      await api(`/api/v1/artifacts/${created.id}/content`, {
        method: 'PUT',
        headers: { 'content-type': 'text/html' },
        body: '<h1>v2 body</h1>',
      }),
      200,
    );

    const pid = created.public_id;
    const versions = await json<{
      current_version: number;
      items: Array<{ version: number; preview_url: string }>;
    }>(await api(`/api/v1/artifacts/${created.id}/versions`), 200);
    expect(versions.current_version).toBe(2);
    expect(versions.items.map((v) => ({ version: v.version, preview_url: v.preview_url }))).toEqual([
      { version: 2, preview_url: `${MAIN}/s/${pid}?version=2` },
      { version: 1, preview_url: `${MAIN}/s/${pid}?version=1` },
    ]);

    for (const item of versions.items) {
      // Owner gets 200 and loads that exact preview_version.
      const ownerShell = await fetchRaw(item.preview_url, { headers: { cookie: session } });
      expect(ownerShell.status, `owner v${item.version}`).toBe(200);
      const html = await ownerShell.text();
      const match = html.match(/<script type="application\/json" id="viewer-init">([\s\S]*?)<\/script>/);
      expect(match, `viewer-init v${item.version}`).toBeTruthy();
      const init = JSON.parse(match![1]);
      expect(init.preview_version).toBe(item.version);
      expect(init.content_url).toBe(`${content(pid, item.version)}/`);

      const cookie = await authCookieFromFrameUrl(init.frame_url, content(pid, item.version));
      const contentRes = await fetchRaw(`${content(pid, item.version)}/`, {
        headers: { cookie, 'user-agent': BROWSER_UA, 'sec-fetch-dest': 'iframe' },
      });
      expect(contentRes.status, `content v${item.version}`).toBe(200);
      expect(await contentRes.text()).toBe(`<h1>v${item.version} body</h1>`);

      // Non-owners (anonymous and API token callers) get 404.
      expect((await fetchRaw(item.preview_url)).status, `anon v${item.version}`).toBe(404);
      expect(
        (await fetchRaw(item.preview_url, { headers: { authorization: `Bearer ${token}` } })).status,
        `token v${item.version}`,
      ).toBe(404);
    }

    // Regenerating the share link updates preview_url to the new public_id.
    const oldV1Url = versions.items.find((v) => v.version === 1)!.preview_url;
    const regen = await json(await api(`/api/v1/artifacts/${created.id}/regenerate-link`, { method: 'POST' }), 200);
    const newPid = regen.public_id;
    expect(newPid).not.toBe(pid);

    const afterRegen = await json<{
      current_version: number;
      items: Array<{ version: number; preview_url: string }>;
    }>(await api(`/api/v1/artifacts/${created.id}/versions`), 200);
    expect(afterRegen.items.map((v) => ({ version: v.version, preview_url: v.preview_url }))).toEqual([
      { version: 2, preview_url: `${MAIN}/s/${newPid}?version=2` },
      { version: 1, preview_url: `${MAIN}/s/${newPid}?version=1` },
    ]);

    expect((await fetchRaw(oldV1Url, { headers: { cookie: session } })).status).toBe(404);
    const newV1Url = afterRegen.items.find((v) => v.version === 1)!.preview_url;
    const newOwnerShell = await fetchRaw(newV1Url, { headers: { cookie: session } });
    expect(newOwnerShell.status).toBe(200);
    const newHtml = await newOwnerShell.text();
    const newMatch = newHtml.match(/<script type="application\/json" id="viewer-init">([\s\S]*?)<\/script>/);
    expect(newMatch).toBeTruthy();
    expect(JSON.parse(newMatch![1]).preview_version).toBe(1);
    expect((await fetchRaw(newV1Url)).status).toBe(404);
  });
});
