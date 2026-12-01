import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { classifyHost, contentOrigin } from '../src/lib/hosts';

const ID = '0b6c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3';
const env = (suffix?: string) => ({ MAIN_HOST: 'share.example.com', CONTENT_ZONE: 'example-content.com', CONTENT_HOST_SUFFIX: suffix }) as Env;

describe('host classification', () => {
  it('defaults to the -share suffix', () => {
    expect(classifyHost(env(), `${ID}-share.example-content.com`)).toEqual({ kind: 'content', id: ID });
    expect(contentOrigin(env(), ID, new URL('https://share.example.com/'))).toBe(`https://${ID}-share.example-content.com`);
  });

  it('honours a custom suffix and rejects the old one', () => {
    expect(classifyHost(env('-s'), `${ID}-s.example-content.com`)).toEqual({ kind: 'content', id: ID });
    expect(classifyHost(env('-s'), `${ID}-share.example-content.com`).kind).toBe('unknown');
    expect(contentOrigin(env('-view'), ID, new URL('http://share.localhost:8787/'))).toBe(`http://${ID}-view.example-content.com:8787`);
  });

  it('supports an empty suffix', () => {
    expect(classifyHost(env(''), `${ID}.example-content.com`)).toEqual({ kind: 'content', id: ID });
  });

  it('rejects suffixes that cannot form a DNS label', () => {
    for (const bad of ['-share.', 'sh_are', '-', 'x'.repeat(28)]) {
      expect(() => classifyHost(env(bad), `${ID}${bad}.example-content.com`), bad).toThrow(/CONTENT_HOST_SUFFIX/);
    }
  });

  it('matches versioned preview hosts and rejects invalid version labels', () => {
    const ref = new URL('https://share.example.com/');
    expect(classifyHost(env(), `${ID}-v1-share.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 1 });
    expect(classifyHost(env(), `${ID}-v42-share.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 42 });
    expect(classifyHost(env('-s'), `${ID}-v3-s.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 3 });
    expect(classifyHost(env(''), `${ID}-v7.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 7 });
    expect(contentOrigin(env(), ID, ref, 2)).toBe(`https://${ID}-v2-share.example-content.com`);
    expect(contentOrigin(env(''), ID, new URL('http://share.localhost:8787/'), 5)).toBe(`http://${ID}-v5.example-content.com:8787`);

    // Exact version bounds: 999_999_999 (9 digits) is accepted; 1_000_000_000 (10 digits), 0, negative, float, NaN/Infinity are rejected.
    expect(classifyHost(env(), `${ID}-v999999999-share.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 999_999_999 });
    expect(contentOrigin(env(), ID, ref, 999_999_999)).toBe(`https://${ID}-v999999999-share.example-content.com`);
    expect(classifyHost(env(), `${ID}-v1000000000-share.example-content.com`).kind).toBe('unknown');
    expect(classifyHost(env(), `${ID}-v0-share.example-content.com`).kind).toBe('unknown');
    expect(classifyHost(env(), `${ID}-v01-share.example-content.com`).kind).toBe('unknown');
    expect(classifyHost(env(), `${ID}-v-1-share.example-content.com`).kind).toBe('unknown');
    expect(classifyHost(env(), `${ID}-v1.5-share.example-content.com`).kind).toBe('unknown');
    expect(classifyHost(env(), `${ID}-vabc-share.example-content.com`).kind).toBe('unknown');
    for (const badVersion of [0, -1, 1.5, 1_000_000_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => contentOrigin(env(), ID, ref, badVersion), String(badVersion)).toThrow(/Invalid preview version/);
    }

    // Exact 63-char vs 64-char DNS label boundary: UUID (36) + "-v1" (3) + suffix (24 => 63, 25 => 64).
    const s24 = 'x'.repeat(24);
    const s25 = 'x'.repeat(25);
    expect(`${ID}-v1${s24}`.length).toBe(63);
    expect(`${ID}-v1${s25}`.length).toBe(64);
    expect(classifyHost(env(s24), `${ID}-v1${s24}.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 1 });
    expect(contentOrigin(env(s24), ID, ref, 1)).toBe(`https://${ID}-v1${s24}.example-content.com`);
    expect(classifyHost(env(s25), `${ID}-v1${s25}.example-content.com`).kind).toBe('unknown');
    expect(() => contentOrigin(env(s25), ID, ref, 1)).toThrow(/exceeds 63/);

    // 9-digit version boundary: UUID (36) + "-v999999999" (11) + suffix (16 => 63, 17 => 64).
    const s16 = 'x'.repeat(16);
    const s17 = 'x'.repeat(17);
    expect(`${ID}-v999999999${s16}`.length).toBe(63);
    expect(`${ID}-v999999999${s17}`.length).toBe(64);
    expect(classifyHost(env(s16), `${ID}-v999999999${s16}.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 999_999_999 });
    expect(contentOrigin(env(s16), ID, ref, 999_999_999)).toBe(`https://${ID}-v999999999${s16}.example-content.com`);
    expect(classifyHost(env(s17), `${ID}-v999999999${s17}.example-content.com`).kind).toBe('unknown');
    expect(() => contentOrigin(env(s17), ID, ref, 999_999_999)).toThrow(/exceeds 63/);
  });

  it('normalizes uppercase hostnames and avoids collisions with edge suffixes', () => {
    const ref = new URL('https://share.example.com/');
    expect(classifyHost(env(), `${ID.toUpperCase()}-SHARE.EXAMPLE-CONTENT.COM`)).toEqual({ kind: 'content', id: ID });
    expect(classifyHost(env(), `${ID.toUpperCase()}-V12-SHARE.EXAMPLE-CONTENT.COM`)).toEqual({ kind: 'content', id: ID, version: 12 });

    // Suffix '0': live host and versioned hosts stay distinct without ambiguity.
    expect(contentOrigin(env('0'), ID, ref)).toBe(`https://${ID}0.example-content.com`);
    expect(contentOrigin(env('0'), ID, ref, 1)).toBe(`https://${ID}-v10.example-content.com`);
    expect(classifyHost(env('0'), `${ID}0.example-content.com`)).toEqual({ kind: 'content', id: ID });
    expect(classifyHost(env('0'), `${ID}-v10.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 1 });
    expect(classifyHost(env('0'), `${ID}-v120.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 12 });

    // Suffix '-v1': live host carries '-v1' once; versioned hosts carry '-v<N>-v1'.
    expect(contentOrigin(env('-v1'), ID, ref)).toBe(`https://${ID}-v1.example-content.com`);
    expect(contentOrigin(env('-v1'), ID, ref, 1)).toBe(`https://${ID}-v1-v1.example-content.com`);
    expect(contentOrigin(env('-v1'), ID, ref, 2)).toBe(`https://${ID}-v2-v1.example-content.com`);
    expect(classifyHost(env('-v1'), `${ID}-v1.example-content.com`)).toEqual({ kind: 'content', id: ID });
    expect(classifyHost(env('-v1'), `${ID}-v1-v1.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 1 });
    expect(classifyHost(env('-v1'), `${ID}-v2-v1.example-content.com`)).toEqual({ kind: 'content', id: ID, version: 2 });
  });

  it('matches the main host and ignores everything else', () => {
    expect(classifyHost(env(), 'SHARE.example.com')).toEqual({ kind: 'main' });
    expect(classifyHost(env(), 'evil.example-content.com').kind).toBe('unknown');
    expect(classifyHost(env(), `${ID}-share.example-content.com.evil.com`).kind).toBe('unknown');
    expect(classifyHost(env(), `x${ID}-share.example-content.com`).kind).toBe('unknown');
  });
});

import { safeRelativePath } from '../src/lib/http';

describe('safeRelativePath', () => {
  it.each([
    ['/ok?x=1#h', '/ok?x=1#h'],
    ['/a/b', '/a/b'],
    ['//evil.com', '/'],
    ['/\\evil.com', '/'],
    ['/\t/evil.com', '/'],
    ['/\n/evil.com', '/'],
    ['/.//evil.com', '/'],
    ['/%2e//evil.com', '/'],
    ['/a/..//evil.com', '/'],
    ['https://evil.com', '/'],
    ['evil.com', '/'],
    ['', '/'],
    [null, '/'],
  ])('%j → %s', (input, expected) => {
    expect(safeRelativePath(input)).toBe(expected);
  });
});

import { mainOrigin } from '../src/lib/hosts';

describe('origins are lowercase', () => {
  it('matches what browsers send in Origin', () => {
    const env = { MAIN_HOST: 'Share.Example.com', CONTENT_ZONE: 'Example-Content.com' } as Env;
    expect(mainOrigin(env, new URL('https://share.example.com/'))).toBe('https://share.example.com');
    expect(contentOrigin(env, ID, new URL('https://share.example.com/'))).toBe(`https://${ID}-share.example-content.com`);
  });
});
