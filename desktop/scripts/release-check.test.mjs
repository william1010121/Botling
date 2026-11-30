import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASE_MAJORS, checkMetadata, checkMetadataV3, checkFeed, assetNames, parseFeed, releaseTrack, tagVersion, releaseFlags, checkPublishedV3, checkCiGreen, v3Tag, V3_CHANNEL } from './release-check.mjs';
import { assertV3ReleaseVersion, resolveBuilderConfigPath } from './package.mjs';

const pkg3 = { version: '3.2.2' };
const lock3 = { version: '3.2.2', packages: { '': { version: '3.2.2' } } };
test('a v3 tag carries the update channel, and a bare or retired 2.x tag is refused', () => {
  assert.equal(V3_CHANNEL, 'v3');
  assert.equal(v3Tag('3.2.2'), 'v3.2.2-v3');
  assert.equal(checkMetadata(pkg3, lock3, 'v3.2.2-v3'), '3.2.2');
  assert.equal(checkMetadataV3(pkg3, lock3, 'v3.2.2-v3'), '3.2.2');
  assert.equal(checkMetadata(pkg3, lock3), '3.2.2');
  for (const tag of ['v3.2.2', 'v3.2.2-v2', 'v3.2.3-v3', 'v2.6.0', '3.2.2-v3']) {
    assert.throws(() => checkMetadata(pkg3, lock3, tag), /tag must be v3\.2\.2-v3/);
  }
  for (const version of ['2.6.0', '3.0.0-beta.1', '3.2', '4.0.0-beta.1', '5.0.0']) {
    assert.throws(() => checkMetadata({ version }, { version, packages: { '': { version } } }, undefined), /Expected a stable release version/);
  }
  assert.deepEqual(RELEASE_MAJORS, [3, 4]);
  const pkg4 = { version: '4.0.0' };
  assert.equal(checkMetadata(pkg4, { version: '4.0.0', packages: { '': { version: '4.0.0' } } }), '4.0.0');
  assert.throws(() => checkMetadata(pkg3, { ...lock3, version: '3.2.1' }), /differ/);
  assert.throws(() => checkMetadata(pkg3, { ...lock3, packages: { '': { version: '3.2.1' } } }), /differ/);
});

test('releaseTrack: only v3.x.y-v3 (or 3.x package version with no tag) passes', () => {
  assert.equal(releaseTrack('v3.2.2-v3'), 'v3');
  assert.throws(() => releaseTrack('v3.2.2'), /v3\.x\.y-v3/);
  assert.throws(() => releaseTrack('v3.2.2-beta.1'), /v3\.x\.y-v3/);
  assert.throws(() => releaseTrack('v3.2.2-v3-x'), /v3\.x\.y-v3/);
  assert.throws(() => releaseTrack('v2.6.0'), /Unknown release tag/);
  assert.throws(() => releaseTrack('v4.0.0'), /Unknown release tag/);
  assert.throws(() => releaseTrack('latest'), /Unknown release tag/);
  assert.equal(releaseTrack(undefined, '3.2.2'), 'v3');
  assert.throws(() => releaseTrack('', '2.6.0'), /Cannot tell/);
  assert.throws(() => releaseTrack('', '4.0.0'), /Cannot tell/);
  assert.throws(() => releaseTrack('', undefined), /Cannot tell/);
});

test('tagVersion drops the v and the channel suffix', () => {
  assert.equal(tagVersion('v3.2.2-v3'), '3.2.2');
  assert.throws(() => tagVersion('v3.2.2'));
  assert.throws(() => tagVersion('v2.6.0'));
});

test('v3 stays a pre-release, never Latest, and is not published by the workflow', () => {
  assert.deepEqual(releaseFlags('v3'), ['--prerelease', '--latest=false']);
  assert.deepEqual(releaseFlags(), ['--prerelease', '--latest=false']);
  assert.ok(!releaseFlags('v3').includes('--draft=false'));
  assert.throws(() => releaseFlags('v2'));
  assert.throws(() => releaseFlags('v4'));
});

test('a published v3 release must be a pre-release and not GitHub Latest', () => {
  const view = { tagName: 'v3.2.2-v3', isPrerelease: true, isDraft: true };
  checkPublishedV3('v3.2.2-v3', view, 'v2.6.0');
  checkPublishedV3('v3.2.2-v3', view, undefined);
  assert.throws(() => checkPublishedV3('v3.2.2-v3', { ...view, isPrerelease: false }, 'v2.6.0'), /not marked pre-release/);
  assert.throws(() => checkPublishedV3('v3.2.2-v3', { ...view, isPrerelease: undefined }, 'v2.6.0'), /not marked pre-release/);
  assert.throws(() => checkPublishedV3('v3.2.2-v3', view, 'v3.2.2-v3'), /Latest/);
  assert.throws(() => checkPublishedV3('v3.2.2-v3', { ...view, tagName: 'v3.2.1-v3' }, 'v2.6.0'), /is not v3\.2\.2-v3/);
  assert.throws(() => checkPublishedV3('v3.2.2-v3', undefined, 'v2.6.0'));
});

const zip = Buffer.from('synthetic ZIP bytes');
const feed3 = (version, bytes = zip, name = `Botling-3-${version}-mac-arm64.zip`) => `version: ${version}
files:
  - url: ${name}
    sha512: ${createHash('sha512').update(bytes).digest('base64')}
    size: ${bytes.length}
path: ${name}
sha512: ${createHash('sha512').update(bytes).digest('base64')}
releaseDate: '2026-10-31T00:00:00.000Z'
`;

test('v3 assets: Botling-3 zip and dmg, the v3-mac.yml feed, macOS only', () => {
  assert.deepEqual(assetNames('3.2.2', 'mac'), { feed: 'v3-mac.yml', files: ['Botling-3-3.2.2-mac-arm64.zip', 'Botling-3-3.2.2-mac-arm64.dmg'] });
  assert.deepEqual(parseFeed(feed3('3.2.2')).files.map((file) => file.url), ['Botling-3-3.2.2-mac-arm64.zip']);
  assert.throws(() => assetNames('3.2.2', 'win'), /only macOS/);
  assert.throws(() => assetNames('3.2.2', 'linux'), /only macOS/);
  assert.throws(() => assetNames('3.2.2', 'amiga'), /only macOS/);
  const read = () => zip;
  checkFeed(feed3('3.2.2'), '3.2.2', 'mac', read);
  assert.throws(() => checkFeed(feed3('3.2.2', zip, 'Botling-2-3.2.2-mac-arm64.zip'), '3.2.2', 'mac', read), /does not list Botling-3-3\.2\.2/);
  assert.throws(() => checkFeed(feed3('3.2.1'), '3.2.2', 'mac', read), /not 3\.2\.2/);
  assert.throws(() => checkFeed(feed3('3.2.2'), '3.2.2', 'mac', () => Buffer.from('tampered')), /Checksum/);
});

const here = fileURLToPath(new URL('.', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [join(here, 'release-check.mjs'), ...args], { encoding: 'utf8' });
test('--print-plan gives the workflow its line, version and finishing flags, and fails a bad tag', () => {
  assert.equal(run('--print-plan', 'v3.2.2-v3').stdout, 'track=v3\nversion=3.2.2\nrelease_flags=--prerelease --latest=false\n');
  const bare = run('--print-plan', 'v3.2.2');
  assert.notEqual(bare.status, 0);
  assert.match(bare.stderr, /v3\.x\.y-v3/);
  assert.notEqual(run('--print-plan', 'v2.6.0').status, 0);
  assert.notEqual(run('--print-plan', 'v9.0.0').status, 0);
});

test('--published v3 reads the gh release view and refuses a non-pre-release or a Latest one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-check-'));
  const file = join(dir, 'view.json');
  writeFileSync(file, JSON.stringify({ tagName: 'v3.2.2-v3', isPrerelease: true, isDraft: true }));
  assert.equal(run('--published', 'v3', '--tag', 'v3.2.2-v3', '--release', file, '--latest-tag', 'v2.6.0').status, 0);
  assert.equal(run('--published', 'v3', '--tag', 'v3.2.2-v3', '--release', file, '--latest-tag', '').status, 0);
  assert.notEqual(run('--published', 'v3', '--tag', 'v3.2.2-v3', '--release', file, '--latest-tag', 'v3.2.2-v3').status, 0);
  writeFileSync(file, JSON.stringify({ tagName: 'v3.2.2-v3', isPrerelease: false, isDraft: false }));
  assert.notEqual(run('--published', 'v3', '--tag', 'v3.2.2-v3', '--release', file).status, 0);
  assert.notEqual(run('--published', 'v2', '--tag', 'v2.6.0', '--release', file).status, 0);
});

// The workflow wiring that no function can check: single Botling 3 macOS track.
const workflow = readFileSync(join(here, '../../.github/workflows/release.yml'), 'utf8');
const job = name => { const start = workflow.indexOf(`\n  ${name}:\n`); assert.ok(start >= 0, `job ${name}`); const next = workflow.slice(start + 1).search(/\n  [a-z]+:\n/); return next < 0 ? workflow.slice(start) : workflow.slice(start, start + 1 + next); };
test('release.yml: only v3.* tags trigger it, plan gates every job, and Windows/Linux 2.x jobs are gone', () => {
  assert.match(workflow, /tags: \['v3\.\*'\]/);
  assert.doesNotMatch(workflow, /'v2\.\*'/);
  assert.doesNotMatch(workflow, /\n  windows:\n/);
  assert.doesNotMatch(workflow, /\n  linux:\n/);
  assert.match(job('plan'), /release-check\.mjs --print-plan "\$TAG"/);
  for (const name of ['candidate', 'publish']) assert.match(job(name), /needs: (\[plan|plan)/, `${name} needs plan`);
  assert.doesNotMatch(workflow, /BOTLING_V3_VERSION|TRIAL_BUILD|botlingDevTrial|dist:mac:v3|dist\/v3\//);
});

test('release.yml: candidate validates v3 metadata, packages with dist:mac into dist/, verifies Botling 3.app, and uploads v3-mac.yml', () => {
  const candidate = job('candidate');
  assert.match(candidate, /release-check\.mjs --tag "\$REF_NAME"/);
  assert.match(candidate, /npm run dist:mac/);
  assert.match(candidate, /dist\/Botling-3-\$VERSION-mac-arm64\.zip/);
  assert.match(candidate, /Botling 3\.app/);
  assert.match(candidate, /release-check\.mjs --artifacts dist --platform mac/);
  assert.match(candidate, /desktop\/dist\/v3-mac\.yml/);
  assert.doesNotMatch(candidate, /latest-mac\.yml|botling-agent/);
});

test('release.yml: the publish job never makes a v3 release Latest or public, and checks it after', () => {
  const publish = job('publish');
  assert.match(publish, /needs: \[plan, candidate\]/);
  assert.match(publish, /RELEASE_FLAGS: \$\{\{ needs\.plan\.outputs\.release_flags \}\}/);
  assert.match(publish, /gh release edit "\$TAG" \$RELEASE_FLAGS/);
  assert.doesNotMatch(publish, /--latest\s*$/m);
  assert.doesNotMatch(publish, /--draft=false/);
  assert.match(publish, /release-check\.mjs --published v3 --tag "\$TAG" --release/);
  assert.match(publish, /A v3 release must not hold \$f/);
  assert.match(publish, /v3-mac\.yml/);
});

const mkRoot = (pkgJson, lockJson) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'release-root-')));
  mkdirSync(join(root, 'scripts'));
  copyFileSync(join(here, 'release-check.mjs'), join(root, 'scripts/release-check.mjs'));
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkgJson));
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lockJson));
  return root;
};
const runIn = (root, ...args) => spawnSync(process.execPath, [join(root, 'scripts/release-check.mjs'), ...args], { encoding: 'utf8' });
const mkDist = files => {
  const dir = mkdtempSync(join(tmpdir(), 'release-dist-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
};
const dist3 = (version = '3.2.2') => mkDist({ [`Botling-3-${version}-mac-arm64.zip`]: zip, [`Botling-3-${version}-mac-arm64.dmg`]: 'dmg', 'v3-mac.yml': feed3(version) });

test('the command line checks Botling 3 metadata, tags, and v3-mac.yml artifacts by default', () => {
  const root3 = mkRoot(pkg3, lock3);
  const ok = runIn(root3, '--tag', 'v3.2.2-v3', '--artifacts', dist3(), '--platform', 'mac');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Botling 3\.2\.2: requested release checks passed/);
  assert.equal(runIn(root3).status, 0);
  assert.equal(runIn(root3, '--track', 'v3').status, 0);
  // Bare v3 tag, 2.x feed, bad checksum, non-mac platform, and non-v3 track are refused.
  assert.notEqual(runIn(root3, '--tag', 'v3.2.2').status, 0);
  assert.notEqual(runIn(root3, '--artifacts', mkDist({ 'Botling-2-3.2.2-mac-arm64.zip': zip, 'Botling-2-3.2.2-mac-arm64.dmg': 'dmg', 'latest-mac.yml': feed3('3.2.2') }), '--platform', 'mac').status, 0);
  assert.notEqual(runIn(root3, '--artifacts', mkDist({ 'Botling-3-3.2.2-mac-arm64.zip': zip, 'Botling-3-3.2.2-mac-arm64.dmg': 'dmg', 'v3-mac.yml': feed3('3.2.2', Buffer.from('other')) }), '--platform', 'mac').status, 0);
  assert.notEqual(runIn(root3, '--artifacts', dist3(), '--platform', 'win').status, 0);
  assert.match(runIn(root3, '--track', 'v2').stderr, /only supports v3/);
  // Retired 2.x package metadata is refused.
  const root2 = mkRoot({ version: '2.0.0' }, { version: '2.0.0', packages: { '': { version: '2.0.0' } } });
  assert.notEqual(runIn(root2).status, 0);
});

test('package.mjs validates a stable 3.x.y or 4.x.y version on release builds and always selects electron-builder.config.cjs', () => {
  assert.equal(resolveBuilderConfigPath([], '/d'), '/d/electron-builder.config.cjs');
  assert.equal(resolveBuilderConfigPath(['--v3', '--mac'], '/d'), '/d/electron-builder.config.cjs');
  const release = { BOTLING_RELEASE_BUILD: '1' };
  assert.doesNotThrow(() => assertV3ReleaseVersion(['--mac'], release, '3.2.3'));
  assert.doesNotThrow(() => assertV3ReleaseVersion(['--mac'], release, '4.0.0'));
  assert.throws(() => assertV3ReleaseVersion(['--mac'], release, '2.6.0'), /stable 3\.x\.y or 4\.x\.y/);
  assert.throws(() => assertV3ReleaseVersion(['--mac'], release, '5.0.0'), /stable 3\.x\.y or 4\.x\.y/);
  assert.throws(() => assertV3ReleaseVersion(['--mac'], release, '3.0.0-beta.1'), /stable 3\.x\.y or 4\.x\.y/);
  // Local dev builds (without BOTLING_RELEASE_BUILD=1) are not gated.
  assert.doesNotThrow(() => assertV3ReleaseVersion(['--dir'], {}, '3.0.0-dev.1'));
});

// Steps of a workflow job, found by a marker in the step's own text; `script` is the step's `run:` body.
const steps = name => job(name).split(/\n      - (?=\S)/).slice(1);
const step = (jobName, marker) => {
  const hits = steps(jobName).filter(s => s.includes(marker));
  assert.equal(hits.length, 1, `${jobName}: one step holds ${marker}`);
  return hits[0];
};
const script = text => {
  const body = /\n {8}run: \|\n((?: {10}[^\n]*\n|\n)+)/.exec(`${text}\n`)?.[1];
  assert.ok(body, 'a run body');
  return body.split('\n').map(line => line.slice(10)).join('\n');
};
const ifOf = text => /\n {8}if: (.*)\n/.exec(text)?.[1];

const publishCheck = (version, names) => {
  const temp = mkdtempSync(join(tmpdir(), 'release-publish-'));
  mkdirSync(join(temp, 'assets'));
  for (const name of names) writeFileSync(join(temp, 'assets', name), 'x');
  const result = spawnSync('bash', ['-c', script(step('publish', 'name: Check the assets match the tag'))], {
    encoding: 'utf8', env: { ...process.env, VERSION: version, TAG: `v${version}-v3`, RUNNER_TEMP: temp },
  });
  return { status: result.status, out: result.stdout + result.stderr };
};
const assets3 = ['Botling-3-3.2.2-mac-arm64.zip', 'Botling-3-3.2.2-mac-arm64.dmg', 'v3-mac.yml', 'SHA256SUMS.txt'];
test('release.yml publish: a v3 release holds the macOS assets and forbids legacy 2.x feeds', () => {
  assert.equal(publishCheck('3.2.2', assets3).status, 0);
  for (const feedName of ['latest-mac.yml', 'latest-linux.yml', 'latest.yml']) {
    const result = publishCheck('3.2.2', [...assets3, feedName]);
    assert.notEqual(result.status, 0, feedName);
    assert.match(result.out, new RegExp(`must not hold ${feedName.replace('.', '\\.')}`));
  }
  for (const missing of assets3) {
    const result = publishCheck('3.2.2', assets3.filter(name => name !== missing));
    assert.notEqual(result.status, 0, missing);
    assert.match(result.out, new RegExp(`Missing asset ${missing.replace('.', '\\.')}`));
  }
});

// CI gate tests
const SHA = 'a7d379a0d10a0afe8f470fa0469cf1892a543a9a';
const OTHER = '4f2745f9e142065b3e28c0a9e0b933984db37626';
const ciRun = (databaseId, status, conclusion, createdAt, headSha = SHA) => ({ databaseId, status, conclusion, headSha, createdAt });
test('the CI gate passes only a finished, successful CI run of the tagged commit and fails closed otherwise', () => {
  assert.equal(checkCiGreen(SHA, [ciRun(7, 'completed', 'success', '2026-11-18T15:17:35Z')]), 7);
  assert.throws(() => checkCiGreen(SHA, []), /no CI run found/);
  assert.throws(() => checkCiGreen(SHA, [ciRun(8, 'completed', 'success', '2026-11-18T15:17:35Z', OTHER)]), /no CI run found/);
  assert.throws(() => checkCiGreen(SHA, [ciRun(9, 'queued', '', '2026-11-18T15:17:35Z')]), /still queued/);
  assert.throws(() => checkCiGreen(SHA, [ciRun(9, 'in_progress', '', '2026-11-18T15:17:35Z')]), /still in_progress/);
  assert.throws(() => checkCiGreen(SHA, [ciRun(9, 'pending', null, '2026-11-18T15:17:35Z')]), /still pending/);
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'neutral', '', null, undefined]) {
    assert.throws(() => checkCiGreen(SHA, [ciRun(10, 'completed', conclusion, '2026-11-18T15:17:35Z')]), /not success/, String(conclusion));
  }
  assert.throws(() => checkCiGreen(SHA, [ciRun(11, 'in_progress', '', '2026-11-18T16:00:00Z'), ciRun(10, 'completed', 'success', '2026-11-18T15:00:00Z')]), /still in_progress/);
  assert.equal(checkCiGreen(SHA, [ciRun(10, 'completed', 'cancelled', '2026-11-18T15:00:00Z'), ciRun(11, 'completed', 'success', '2026-11-18T16:00:00Z')]), 11);
  assert.equal(checkCiGreen(SHA, [ciRun(11, 'completed', 'success', '2026-11-18T16:00:00Z'), ciRun(10, 'completed', 'failure', '2026-11-18T15:00:00Z')]), 11);
  assert.throws(() => checkCiGreen(SHA, [ciRun(10, 'completed', 'success', '2026-11-18T15:00:00Z'), ciRun(11, 'completed', 'failure', '2026-11-18T16:00:00Z')]), /newest CI run 11/);
  assert.throws(() => checkCiGreen(SHA, { message: 'Not Found' }), /not a JSON array/);
  assert.throws(() => checkCiGreen(SHA, [null, 'x', 3]), /no CI run found/);
  assert.throws(() => checkCiGreen(SHA.slice(0, 9), [ciRun(7, 'completed', 'success', '2026-11-18T15:17:35Z', SHA.slice(0, 9))]), /40-character/);
  assert.throws(() => checkCiGreen('', []), /40-character/);
  assert.throws(() => checkCiGreen(undefined, []), /40-character/);
});

test('--ci-green reads the gh run list file and exits non-zero for every case that is not a finished success', () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-check-ci-'));
  const file = join(dir, 'runs.json');
  const put = value => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  put([ciRun(7, 'completed', 'success', '2026-11-18T15:17:35Z')]);
  const ok = run('--ci-green', SHA, '--runs', file);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /CI run 7 for a7d379a0d.*: success/);
  for (const bad of [[], [ciRun(7, 'in_progress', '', '2026-11-18T15:17:35Z')], [ciRun(7, 'completed', 'failure', '2026-11-18T15:17:35Z')], [ciRun(7, 'completed', 'success', '2026-11-18T15:17:35Z', OTHER)], '', 'not json', '{"message":"Bad credentials"}']) {
    put(bad);
    assert.notEqual(run('--ci-green', SHA, '--runs', file).status, 0, JSON.stringify(bad));
  }
  put([ciRun(7, 'completed', 'success', '2026-11-18T15:17:35Z')]);
  assert.notEqual(run('--ci-green', SHA).status, 0, 'no --runs');
  assert.notEqual(run('--ci-green', SHA, '--runs', join(dir, 'missing.json')).status, 0, 'no such file');
  assert.notEqual(run('--ci-green', 'abc123', '--runs', file).status, 0, 'a short sha');
});

test('release.yml: the plan job gates a tag build on CI, and the candidate job runs no full unit suite but keeps the typecheck and signed build', () => {
  const gate = step('plan', 'name: CI must be green for the tagged commit');
  assert.equal(ifOf(gate), "${{ github.ref_type == 'tag' }}");
  assert.match(gate, /\n {10}GH_TOKEN: \$\{\{ github\.token \}\}\n/);
  assert.match(gate, /\n {10}SHA: \$\{\{ github\.sha \}\}\n/);
  const body = script(gate);
  assert.match(body, /gh run list -R "\$GITHUB_REPOSITORY" --workflow ci\.yml --commit "\$SHA" /);
  assert.match(body, /--json databaseId,status,conclusion,headSha,createdAt > "\$RUNNER_TEMP\/ci-runs\.json"/);
  assert.match(body, /node desktop\/scripts\/release-check\.mjs --ci-green "\$SHA" --runs "\$RUNNER_TEMP\/ci-runs\.json"/);
  assert.doesNotMatch(gate, /continue-on-error|\|\| *(true|:)|set \+e/);
  const names = steps('plan').map(s => /(?:^|\n) *(?:- )?(?:name|id): (\S[^\n]*)/.exec(s)?.[1] ?? '');
  const at = names.findIndex(n => n.startsWith('CI must be green'));
  assert.ok(at >= 0 && at < names.indexOf('plan'), JSON.stringify(names));
  assert.match(job('plan'), /\n {4}permissions:\n {6}contents: read\n {6}actions: read\n/);
  assert.doesNotMatch(job('plan'), /continue-on-error/);
  assert.match(job('candidate'), /\n {4}needs: plan\n/);
  const candidate = job('candidate');
  assert.doesNotMatch(candidate, /test:unit|vitest/);
  assert.match(candidate, /\n {6}- run: npm run typecheck\n/);
  for (const marker of ['name: Require signing credentials', 'name: Package macOS arm64', 'name: Verify the signature, notarization and Gatekeeper', 'name: Check the installers and the update feed']) step('candidate', marker);
  assert.match(script(step('candidate', 'name: Package macOS arm64')), /npm run dist:mac/);
});
