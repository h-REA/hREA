// Run with: node --test scripts/release-docs.test.mts (Node 24 strips the types itself).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  SITE,
  checkPage,
  checkRelease,
  markedVersions,
  readSite,
  versionOfTag
} from './release-docs.mts';

const page = (marker: string) => `# hREA\n\n${marker}\n\nSome text.\n`;
const named = (text: string) => ({ name: 'README.md', text, reread: 'the About section' });

describe('versionOfTag', () => {
  it('drops the happ- prefix the release workflow fires on', () => {
    assert.equal(versionOfTag('happ-0.5.0-beta.2'), '0.5.0-beta.2');
  });

  it('drops a v prefix and a full ref', () => {
    assert.equal(versionOfTag('v0.5.0-beta.2'), '0.5.0-beta.2');
    assert.equal(versionOfTag('refs/tags/happ-0.5.0-beta.2'), '0.5.0-beta.2');
    assert.equal(versionOfTag('0.5.0-beta.2'), '0.5.0-beta.2');
  });
});

describe('markedVersions', () => {
  it('reads the marker, spaces or not', () => {
    assert.deepEqual(markedVersions(page('<!-- release-ready: 0.5.0-beta.2 -->')), ['0.5.0-beta.2']);
    assert.deepEqual(markedVersions(page('<!--release-ready:0.5.0-->')), ['0.5.0']);
  });

  it('is empty when there is no marker', () => {
    assert.deepEqual(markedVersions(page('')), []);
  });
});

describe('checkPage', () => {
  it('passes when the marker names the version, whatever the prefix on either side', () => {
    assert.deepEqual(checkPage(named(page('<!-- release-ready: 0.5.0-beta.2 -->')), 'happ-0.5.0-beta.2'), { ok: true });
    assert.deepEqual(checkPage(named(page('<!-- release-ready: 0.5.0-beta.2 -->')), 'v0.5.0-beta.2'), { ok: true });
    assert.deepEqual(checkPage(named(page('<!-- release-ready: happ-0.5.0-beta.2 -->')), '0.5.0-beta.2'), { ok: true });
  });

  it('refuses a page with no marker, saying what to add', () => {
    const verdict = checkPage(named(page('')), 'happ-0.5.0-beta.2');
    assert.equal(verdict.ok, false);
    if (!verdict.ok) {
      assert.match(verdict.reason, /README\.md has no '<!-- release-ready: 0\.5\.0-beta\.2 -->' marker/);
      assert.match(verdict.reason, /the About section/);
    }
  });

  it('refuses two markers', () => {
    const verdict = checkPage(
      named(page('<!-- release-ready: 0.5.0-beta.1 -->\n<!-- release-ready: 0.5.0-beta.2 -->')),
      'happ-0.5.0-beta.2'
    );
    assert.equal(verdict.ok, false);
    if (!verdict.ok) assert.match(verdict.reason, /README\.md has 2 release-ready markers; keep exactly one/);
  });

  it('refuses a marker left at the previous release, naming what to re-read', () => {
    const verdict = checkPage(named(page('<!-- release-ready: 0.5.0-beta.1 -->')), 'happ-0.5.0-beta.2');
    assert.equal(verdict.ok, false);
    if (!verdict.ok) {
      assert.match(verdict.reason, /README\.md was last re-read for 0\.5\.0-beta\.1, not 0\.5\.0-beta\.2/);
      assert.match(verdict.reason, /the About section/);
      assert.match(verdict.reason, /raise the marker to 0\.5\.0-beta\.2/);
    }
  });

  it('does not take a prefix of the version for the version', () => {
    assert.equal(checkPage(named(page('<!-- release-ready: 0.5.0 -->')), 'happ-0.5.0-beta.2').ok, false);
    assert.equal(checkPage(named(page('<!-- release-ready: 0.5.0-beta.2 -->')), 'happ-0.5.0').ok, false);
  });
});

describe('readSite', () => {
  it('returns the page when the site answers 200', async () => {
    const fetchOk = async () => new Response('<!-- release-ready: 0.5.0-beta.2 -->', { status: 200 });
    assert.deepEqual(await readSite(fetchOk), { ok: true, text: '<!-- release-ready: 0.5.0-beta.2 -->' });
  });

  it('fails closed on a network error', async () => {
    const fetchDown = async () => {
      throw new TypeError('fetch failed');
    };
    const read = await readSite(fetchDown);
    assert.equal(read.ok, false);
    if (!read.ok) {
      assert.match(read.reason, /could not read docs\.hrea\.io/);
      assert.match(read.reason, /fetch failed/);
      assert.match(read.reason, /refused rather than released unchecked/);
    }
  });

  it('fails closed on a non-200 answer', async () => {
    const fetch404 = async () => new Response('404: Not Found', { status: 404 });
    const read = await readSite(fetch404);
    assert.equal(read.ok, false);
    if (!read.ok) assert.match(read.reason, /HTTP 404: the page is not on main/);
  });

  it('fails closed on a server error', async () => {
    const fetch503 = async () => new Response('', { status: 503 });
    const read = await readSite(fetch503);
    assert.equal(read.ok, false);
    if (!read.ok) assert.match(read.reason, /HTTP 503\)/);
  });
});

describe('checkRelease', () => {
  const local: Record<string, string> = {
    'README.md': page('<!-- release-ready: 0.5.0-beta.2 -->'),
    'docs/README.md': page('<!-- release-ready: 0.5.0-beta.2 -->')
  };
  const readLocal = (path: string) => local[path];
  const siteSays = (marker: string) => async () => new Response(page(marker), { status: 200 });

  it('passes when all three surfaces carry the version', async () => {
    const failures = await checkRelease('happ-0.5.0-beta.2', readLocal, siteSays('<!-- release-ready: 0.5.0-beta.2 -->'));
    assert.deepEqual(failures, []);
  });

  it('reports every surface that fails, not only the first', async () => {
    const failures = await checkRelease('happ-0.5.0-beta.3', readLocal, siteSays('<!-- release-ready: 0.5.0-beta.2 -->'));
    assert.equal(failures.length, 3);
    assert.match(failures[0], /^README\.md was last re-read/);
    assert.match(failures[1], /^docs\/README\.md was last re-read/);
    assert.match(failures[2], new RegExp(`^${SITE.name.replace(/[.()]/g, '\\$&')} was last re-read`));
  });

  it('refuses the release when the site cannot be read', async () => {
    const failures = await checkRelease('happ-0.5.0-beta.2', readLocal, async () => {
      throw new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com');
    });
    assert.equal(failures.length, 1);
    assert.match(failures[0], /could not read docs\.hrea\.io/);
  });
});

describe('the repository pages', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const path of ['README.md', 'docs/README.md']) {
    it(`${path} carries exactly one release-ready marker`, () => {
      assert.equal(markedVersions(readFileSync(`${root}/${path}`, 'utf8')).length, 1);
    });
  }
});
