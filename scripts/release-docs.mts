/**
 * release-docs.mts: refuse a `happ-*` release whose documentation was not
 * re-read for it.
 *
 * Three pages describe hREA as a release leaves it: the README, the index of
 * the in-repository docs (`docs/README.md`), and the index of the docs site,
 * docs.hrea.io, published from `main` of h-REA/graphql-developer-docs. Each
 * carries an invisible marker, `<!-- release-ready: X.Y.Z -->`, which whoever
 * re-reads that page raises to the version being released. A tag whose version
 * differs from any of the three is refused before the release is built.
 * The marker proves the page was read for this release, not that it is right.
 *
 * Ported from Requests and Offers' scripts/release-readme.ts.
 *
 * Usage: node scripts/release-docs.mts --tag happ-0.5.0-beta.2
 * Needs Node 24 or later (it runs the TypeScript directly) and nothing else:
 * no install, no Nix shell.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MARKER = /<!--\s*release-ready:\s*(\S+?)\s*-->/g;

export type Verdict = { ok: true } | { ok: false; reason: string };
export type Page = { name: string; text: string; reread: string };
export type SiteRead = { ok: true; text: string } | { ok: false; reason: string };
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Where the site's marker lives, and what to re-read when it is stale. */
export const SITE = {
  name: 'docs.hrea.io (h-REA/graphql-developer-docs, docs/README.md on main)',
  url: 'https://raw.githubusercontent.com/h-REA/graphql-developer-docs/main/docs/README.md',
  reread:
    'the site pages, above all the version strings and download URL in the integration guide and consuming-a-release.md, then merge to main'
};

const LOCAL = [
  {
    path: 'README.md',
    reread: 'the About and Documentation sections'
  },
  {
    path: 'docs/README.md',
    reread:
      'every page under docs/, above all the versions in docs/README.md, consuming-a-release.md, graphql-api.md and getting-started.md'
  }
];

/** `happ-0.5.0-beta.2`, `v0.5.0-beta.2` and `refs/tags/...` all name 0.5.0-beta.2. */
export const versionOfTag = (tag: string): string =>
  tag.replace(/^refs\/tags\//, '').replace(/^happ-/, '').replace(/^v/, '');

export const markedVersions = (text: string): string[] => [...text.matchAll(MARKER)].map((m) => m[1]);

export const checkPage = (page: Page, tag: string): Verdict => {
  const wanted = versionOfTag(tag);
  const found = markedVersions(page.text);
  if (found.length > 1) {
    return { ok: false, reason: `${page.name} has ${found.length} release-ready markers; keep exactly one.` };
  }
  if (found.length === 0) {
    return {
      ok: false,
      reason: `${page.name} has no '<!-- release-ready: ${wanted} -->' marker. Re-read ${page.reread} for ${wanted}, then add it.`
    };
  }
  const marked = versionOfTag(found[0]);
  if (marked !== wanted) {
    return {
      ok: false,
      reason: `${page.name} was last re-read for ${marked}, not ${wanted}. Re-read ${page.reread}, then raise the marker to ${wanted}.`
    };
  }
  return { ok: true };
};

/**
 * Reads the site's index. Any failure to read it refuses the release: a
 * release must not slip through because the check could not look.
 */
export const readSite = async (fetchImpl: Fetch = fetch): Promise<SiteRead> => {
  const refuse = (why: string): SiteRead => ({
    ok: false,
    reason: `could not read docs.hrea.io's marker at ${SITE.url} (${why}). The release is refused rather than released unchecked; re-run this job once the URL answers.`
  });
  try {
    const response = await fetchImpl(SITE.url, { signal: AbortSignal.timeout(20_000) });
    if (response.status === 404) {
      return refuse('HTTP 404: the page is not on main; the site moves to docs/ there with h-REA/graphql-developer-docs#8');
    }
    if (response.status !== 200) return refuse(`HTTP ${response.status}`);
    return { ok: true, text: await response.text() };
  } catch (error) {
    return refuse((error as Error).message);
  }
};

/** Every reason the tag is refused, one per page; empty means it may ship. */
export const checkRelease = async (
  tag: string,
  readLocal: (path: string) => string,
  fetchImpl: Fetch = fetch
): Promise<string[]> => {
  const failures: string[] = [];
  for (const { path, reread } of LOCAL) {
    const verdict = checkPage({ name: path, text: readLocal(path), reread }, tag);
    if (!verdict.ok) failures.push(verdict.reason);
  }
  const site = await readSite(fetchImpl);
  if (!site.ok) {
    failures.push(site.reason);
  } else {
    const verdict = checkPage({ name: SITE.name, text: site.text, reread: SITE.reread }, tag);
    if (!verdict.ok) failures.push(verdict.reason);
  }
  return failures;
};

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--tag');
  const tag = at === -1 ? undefined : argv[at + 1];
  if (!tag) {
    console.error('usage: node scripts/release-docs.mts --tag happ-X.Y.Z');
    process.exit(2);
  }
  const root = fileURLToPath(new URL('..', import.meta.url));
  const failures = await checkRelease(tag, (path) => readFileSync(`${root}/${path}`, 'utf8'));
  if (failures.length > 0) {
    const prefix = process.env.GITHUB_ACTIONS === 'true' ? '::error::' : '';
    for (const reason of failures) console.error(`${prefix}${reason}`);
    process.exit(1);
  }
  console.log(`README.md, docs/README.md and docs.hrea.io are marked ready for ${versionOfTag(tag)}.`);
}
