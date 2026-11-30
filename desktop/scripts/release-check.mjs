// Read-only release gate for Botling 3. Never changes configuration, signs or publishes.
//   node scripts/release-check.mjs [--tag v3.2.2-v3]
//                                                      the 3.x.y version, lockfile and `v3.x.y-v3` tag agree
//   node scripts/release-check.mjs --print-plan <tag|''>
//                                                      key=value lines for the workflow: track, version, release_flags
//   node scripts/release-check.mjs --published v3 --tag <tag> --release <view.json> [--latest-tag <tag>]
//                                                      a v3 release is a pre-release and never GitHub's Latest
//   node scripts/release-check.mjs --ci-green <sha> --runs <runs.json>
//                                                      the CI workflow's runs for that commit (gh run list --commit <sha>
//                                                      --workflow ci.yml --json databaseId,status,conclusion,headSha,createdAt):
//                                                      fails unless there is one and it has finished with success
//   node scripts/release-check.mjs --artifacts <dir> --platform mac
//                                                      the installers and the update feed (v3-mac.yml) that
//                                                      electron-updater reads are all there, and the feed's
//                                                      checksums match the files
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The update channel Botling 3 follows (electron-builder.config.cjs `publish.channel`, src/main/updates.ts UPDATE_CHANNELS). */
export const V3_CHANNEL = 'v3';

/** The tag of a Botling 3 version. electron-updater, with a channel set, only takes a release whose tag's pre-release
 * part is that channel (GitHubProvider.getLatestVersion), so the tag carries `-v3` while the app's version stays 3.x.y. */
export const v3Tag = version => `v${version}-${V3_CHANNEL}`;

/** The major versions a release build may carry in package.json (the one place to change when the line moves on).
 * package.mjs imports this too. Tags and artifact names are not derived from it: the `-v3` channel and `v3-mac.yml` stay. */
export const RELEASE_MAJORS = [3, 4];

/** True for a stable `<major>.x.y` version whose major is in RELEASE_MAJORS. */
export const isReleaseVersion = version => {
  const match = /^(\d+)\.\d+\.\d+$/.exec(version ?? '');
  return match !== null && RELEASE_MAJORS.includes(Number(match[1]));
};

/** The release line's stable version in package.json and the lockfile, and a `v<version>-v3` tag. */
export function checkMetadata(pkg, lock, tag) {
  if (!isReleaseVersion(pkg.version)) throw new Error(`Expected a stable release version (${RELEASE_MAJORS.map(m => `${m}.x.y`).join(' or ')}), got ${pkg.version}`);
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) throw new Error('Package/lock versions differ');
  if (tag !== undefined && tag !== v3Tag(pkg.version)) throw new Error(`Botling 3 tag must be ${v3Tag(pkg.version)}: the -${V3_CHANNEL} suffix is the update channel 3.x installs follow`);
  return pkg.version;
}

export const checkMetadataV3 = checkMetadata;

/** Validates that a tag (or, with no tag, a package version) belongs to Botling 3 (`v3`). Throws for any other shape,
 * so a `v3.2.2` tag without `-v3` (which 3.x installs would never find) or a retired 2.x tag stops the run. */
export function releaseTrack(tag, version) {
  if (tag) {
    if (/^v3\.\d+\.\d+-v3$/.test(tag)) return 'v3';
    if (tag.startsWith('v3.')) throw new Error(`Botling 3 tag must look like v3.x.y-${V3_CHANNEL} (got ${tag}): the -${V3_CHANNEL} suffix is the update channel 3.x installs follow`);
    throw new Error(`Unknown release tag ${tag}`);
  }
  const major = /^(\d+)\./.exec(version ?? '')?.[1];
  if (major === '3') return 'v3';
  throw new Error(`Cannot tell the release line from version ${version}`);
}

/** The app version a tag releases (v3.2.2-v3 -> 3.2.2). */
export const tagVersion = tag => {
  releaseTrack(tag);
  return tag.slice(1, -(V3_CHANNEL.length + 1));
};

/** The `gh release edit` flags that finish a Botling 3 release: stays a pre-release and never Latest, so installed
 * Botling 3 apps following channel `v3` pick up `v3-mac.yml` and releases stay draft until published by hand. */
export const releaseFlags = (track = 'v3') => {
  if (track === 'v3') return ['--prerelease', '--latest=false'];
  throw new Error(`Unknown release line: ${track}`);
};

/** What `gh release view --json isPrerelease,tagName` and `gh api .../releases/latest` say once a v3 release is made. */
export function checkPublishedV3(tag, view, latestTag) {
  if (view?.tagName !== tag) throw new Error(`Release ${view?.tagName} is not ${tag}`);
  if (view.isPrerelease !== true) throw new Error(`${tag} is not marked pre-release: v3 channel updates require a pre-release tag`);
  if (latestTag === tag) throw new Error(`${tag} is GitHub's Latest release: keep v3 releases off Latest`);
}

/**
 * The release builds a commit CI has already tested (the release job runs no full unit suite: it takes over an hour and CI runs
 * it on the same commit). `runs` is what `gh run list --commit <sha> --workflow ci.yml --json databaseId,status,conclusion,headSha,createdAt`
 * printed. Fails closed: no run for the commit, a run still queued or running, or the newest run not a success all refuse the release.
 * Runs of other commits in the list are ignored (a list that does not hold the commit's own run is no evidence).
 */
export function checkCiGreen(sha, runs) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('--ci-green needs the full 40-character commit sha');
  if (!Array.isArray(runs)) throw new Error('the CI run list is not a JSON array');
  const own = runs.filter(run => run && typeof run === 'object' && run.headSha === sha);
  if (own.length === 0) throw new Error(`no CI run found for ${sha}: push main, wait for its CI run to finish green, then push the tag`);
  const open = own.filter(run => run.status !== 'completed');
  if (open.length > 0) throw new Error(`CI run ${open[0].databaseId} for ${sha} is still ${open[0].status || 'not finished'}: wait for it, then run this workflow again`);
  const newest = [...own].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
  if (newest.conclusion !== 'success') throw new Error(`the newest CI run ${newest.databaseId} for ${sha} concluded ${newest.conclusion || 'without a result'}, not success`);
  return newest.databaseId;
}

/** What electron-builder writes for Botling 3 (electron-builder.config.cjs: artifactName Botling-3-..., publish channel v3 → v3-mac.yml). */
export function assetNames(version, platform = 'mac') {
  if (platform !== 'mac') throw new Error(`Botling 3 releases only macOS so far, not ${platform}`);
  return { feed: `${V3_CHANNEL}-mac.yml`, files: [`Botling-3-${version}-mac-arm64.zip`, `Botling-3-${version}-mac-arm64.dmg`] };
}

/** The fields of a v3-mac.yml that matter here: its version and each file's url and sha512 (electron-builder writes plain YAML). */
export function parseFeed(text) {
  const version = /^version:\s*(\S+)/m.exec(text)?.[1];
  const files = [];
  for (const block of text.split(/^  - /m).slice(1)) {
    const url = /^url:\s*(\S+)/m.exec(block)?.[1];
    const sha512 = /^\s*sha512:\s*(\S+)/m.exec(block)?.[1];
    if (url && sha512) files.push({ url: url.replace(/^['"]|['"]$/g, ''), sha512 });
  }
  return { version, files };
}

/** Throws unless the feed names this version and every file it lists is in `read`'s folder with the checksum it states. */
export function checkFeed(feedText, version, platform, read) {
  const { version: feedVersion, files } = parseFeed(feedText);
  if (feedVersion !== version) throw new Error(`Update feed is for ${feedVersion}, not ${version}`);
  const expected = assetNames(version, platform).files.filter((name) => !name.endsWith('.dmg'));
  for (const name of expected) if (!files.some((file) => file.url === name)) throw new Error(`Update feed does not list ${name}`);
  for (const file of files) {
    const bytes = read(file.url);
    if (createHash('sha512').update(bytes).digest('base64') !== file.sha512) throw new Error(`Checksum of ${file.url} differs from the update feed`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const json = name => JSON.parse(readFileSync(join(root, name), 'utf8'));
  const args = process.argv.slice(2);
  const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const pkg = json('package.json');
  if (args.includes('--print-plan')) {
    const tag = value('--print-plan') ?? '';
    const track = releaseTrack(tag, pkg.version);
    console.log(`track=${track}\nversion=${tag ? tagVersion(tag) : ''}\nrelease_flags=${releaseFlags(track).join(' ')}`);
  } else if (args.includes('--ci-green')) {
    const file = value('--runs');
    if (!file || file.startsWith('--')) throw new Error('--ci-green needs --runs <gh run list json>');
    let runs;
    try { runs = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`cannot read the CI run list ${file}`); }
    console.log(`CI run ${checkCiGreen(value('--ci-green'), runs)} for ${value('--ci-green')}: success`);
  } else if (args.includes('--published')) {
    if (value('--published') !== 'v3') throw new Error('--published checks a v3 release');
    const file = value('--release');
    if (!file) throw new Error('--published needs --release <gh release view json>');
    checkPublishedV3(value('--tag'), JSON.parse(readFileSync(file, 'utf8')), value('--latest-tag') || undefined);
    console.log(`${value('--tag')}: pre-release, not Latest`);
  } else {
    const track = value('--track') ?? 'v3';
    if (track !== 'v3') throw new Error('--track only supports v3');
    const tag = value('--tag');
    if (args.includes('--tag') && !tag) throw new Error('--tag needs a value');
    const version = checkMetadata(pkg, json('package-lock.json'), tag);
    if (args.includes('--artifacts')) {
      const dir = value('--artifacts'), platform = value('--platform');
      if (!dir || dir.startsWith('--')) throw new Error('--artifacts needs a directory');
      if (!platform) throw new Error('--artifacts needs --platform mac');
      const names = assetNames(version, platform);
      for (const name of names.files) if (!statSync(join(resolve(dir), name)).isFile() || statSync(join(resolve(dir), name)).size <= 0) throw new Error(`${name} is missing or empty`);
      checkFeed(readFileSync(join(resolve(dir), names.feed), 'utf8'), version, platform, name => readFileSync(join(resolve(dir), name)));
    }
    console.log(`Botling ${version}: requested release checks passed`);
  }
}
