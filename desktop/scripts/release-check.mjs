// Read-only release gate for Botling 3 and 4. Never changes configuration, signs or publishes. The update channel of a
// release line is `v<major>` of package.json (../release-channel.cjs): 3.x -> v3 (tag v3.x.y-v3, feed v3-mac.yml),
// 4.x -> v4 (tag v4.x.y-v4, feed v4-mac.yml).
//   node scripts/release-check.mjs [--track v3|v4] [--tag v3.2.2-v3]
//                                                      the version, lockfile and `v<version>-v<major>` tag agree
//                                                      (--track must name the package version's own line)
//   node scripts/release-check.mjs --print-plan <tag|''>
//                                                      key=value lines for the workflow: track, version, release_flags
//   node scripts/release-check.mjs --published v3|v4 --tag <tag> --release <view.json> [--latest-tag <tag>]
//                                                      a release is a pre-release and never GitHub's Latest
//   node scripts/release-check.mjs --ci-green <sha> --runs <runs.json>
//                                                      the CI workflow's runs for that commit (gh run list --commit <sha>
//                                                      --workflow ci.yml --json databaseId,status,conclusion,headSha,createdAt):
//                                                      fails unless there is one and it has finished with success
//   node scripts/release-check.mjs --artifacts <dir> --platform mac|linux [--arch x64|arm64]
//                                                      the installers and the update feed (v<major>-mac.yml,
//                                                      v<major>-linux.yml, v<major>-linux-arm64.yml) that
//                                                      electron-updater reads are all there, and the feed's
//                                                      checksums match the files
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// The channel rule lives in one file shared with electron-builder.config.cjs and src/main/updates.ts.
const { RELEASE_MAJORS, versionMajor, releaseChannel } = createRequire(import.meta.url)('../release-channel.cjs');

export { RELEASE_MAJORS, releaseChannel };

/** True for a stable `<major>.x.y` version whose major is in RELEASE_MAJORS. package.mjs imports this too. */
export const isReleaseVersion = version => {
  const match = /^(\d+)\.\d+\.\d+$/.exec(version ?? '');
  return match !== null && RELEASE_MAJORS.includes(Number(match[1]));
};

/** The tag of a release version. electron-updater, with a channel set, only takes a release whose tag's pre-release
 * part is that channel (GitHubProvider.getLatestVersion), so the tag carries `-v<major>` while the app's version stays x.y.z. */
export const releaseTag = version => {
  const channel = releaseChannel(version);
  if (channel === null) throw new Error(`Cannot tell the release line from version ${version}`);
  return `v${version}-${channel}`;
};

const tagRule = major => `Botling ${major} tag must look like v${major}.x.y-v${major}`;
const channelNote = major => `the -v${major} suffix is the update channel ${major}.x installs follow`;

/** The release line's stable version in package.json and the lockfile, and a `v<version>-v<major>` tag. */
export function checkMetadata(pkg, lock, tag) {
  if (!isReleaseVersion(pkg.version)) throw new Error(`Expected a stable release version (${RELEASE_MAJORS.map(m => `${m}.x.y`).join(' or ')}), got ${pkg.version}`);
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) throw new Error('Package/lock versions differ');
  if (tag !== undefined && tag !== releaseTag(pkg.version)) throw new Error(`Botling ${versionMajor(pkg.version)} tag must be ${releaseTag(pkg.version)}: ${channelNote(versionMajor(pkg.version))}`);
  return pkg.version;
}

/** Validates that a tag (or, with no tag, a package version) belongs to a release line (`v3`, `v4`). Throws for any other
 * shape, so a `v3.2.2` tag without `-v3` (which 3.x installs would never find), a `v4.0.0-v3` / `v3.2.2-v4` tag whose
 * suffix is another line's channel, or a retired 2.x tag stops the run. */
export function releaseTrack(tag, version) {
  if (tag) {
    const shape = /^v([1-9]\d*)\.\d+\.\d+-v(\d+)$/.exec(tag);
    if (shape && shape[1] === shape[2] && RELEASE_MAJORS.includes(Number(shape[1]))) return `v${shape[1]}`;
    const major = /^v(\d+)\./.exec(tag)?.[1];
    if (major !== undefined && RELEASE_MAJORS.includes(Number(major))) throw new Error(`${tagRule(major)} (got ${tag}): ${channelNote(major)}`);
    throw new Error(`Unknown release tag ${tag}`);
  }
  const major = versionMajor(version);
  if (major !== null && RELEASE_MAJORS.includes(major)) return `v${major}`;
  throw new Error(`Cannot tell the release line from version ${version}`);
}

/** The app version a tag releases (v3.2.2-v3 -> 3.2.2, v4.0.0-v4 -> 4.0.0). */
export const tagVersion = tag => {
  releaseTrack(tag);
  return tag.slice(1, tag.lastIndexOf('-'));
};

/** The `gh release edit` flags that finish a release: it stays a pre-release and never Latest, so installed apps following
 * channel `v<major>` pick up `v<major>-mac.yml` and releases stay draft until published by hand. */
export const releaseFlags = (track = 'v3') => {
  if (/^v\d+$/.test(track) && RELEASE_MAJORS.includes(Number(track.slice(1)))) return ['--prerelease', '--latest=false'];
  throw new Error(`Unknown release line: ${track}`);
};

/** What `gh release view --json isPrerelease,tagName` and `gh api .../releases/latest` say once a release is made. `track` is
 * the line the release must belong to (the plan job's `track` output). */
export function checkPublished(track, tag, view, latestTag) {
  if (releaseTrack(tag) !== track) throw new Error(`${tag} does not belong to release line ${track}`);
  if (view?.tagName !== tag) throw new Error(`Release ${view?.tagName} is not ${tag}`);
  if (view.isPrerelease !== true) throw new Error(`${tag} is not marked pre-release: ${track} channel updates require a pre-release tag`);
  if (latestTag === tag) throw new Error(`${tag} is GitHub's Latest release: keep ${track} releases off Latest`);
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

/** What electron-builder writes (electron-builder.config.cjs: artifactName Botling-3-..., publish channel v<major> → the feeds
 * v<major>-mac.yml, v<major>-linux.yml (x64) and v<major>-linux-arm64.yml). `arch` matters on Linux only; an AppImage names
 * x64 `x86_64` and a .deb `amd64`. */
export function assetNames(version, platform = 'mac', arch = 'x64') {
  if (platform !== 'mac' && platform !== 'linux') throw new Error(`Botling releases only macOS and Linux, not ${platform}`);
  const channel = releaseChannel(version);
  if (channel === null) throw new Error(`Cannot tell the release line from version ${version}`);
  if (platform === 'mac') return { feed: `${channel}-mac.yml`, files: [`Botling-3-${version}-mac-arm64.zip`, `Botling-3-${version}-mac-arm64.dmg`] };
  if (arch !== 'x64' && arch !== 'arm64') throw new Error(`Unknown Linux architecture ${arch}`);
  const [image, deb] = arch === 'x64' ? ['x86_64', 'amd64'] : ['arm64', 'arm64'];
  return { feed: `${channel}-linux${arch === 'x64' ? '' : '-arm64'}.yml`, files: [`Botling-3-${version}-linux-${image}.AppImage`, `Botling-3-${version}-linux-${deb}.deb`] };
}

/** The fields of a v<major>-mac.yml that matter here: its version and each file's url and sha512 (electron-builder writes plain YAML). */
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
export function checkFeed(feedText, version, platform, read, arch) {
  const { version: feedVersion, files } = parseFeed(feedText);
  if (feedVersion !== version) throw new Error(`Update feed is for ${feedVersion}, not ${version}`);
  const expected = assetNames(version, platform, arch).files.filter((name) => !name.endsWith('.dmg'));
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
    const published = value('--published');
    if (!published || published.startsWith('--')) throw new Error('--published needs a release line (v3 or v4)');
    releaseFlags(published); // throws for a line that is not a release line
    const file = value('--release');
    if (!file) throw new Error('--published needs --release <gh release view json>');
    checkPublished(published, value('--tag'), JSON.parse(readFileSync(file, 'utf8')), value('--latest-tag') || undefined);
    console.log(`${value('--tag')}: pre-release, not Latest`);
  } else {
    const tag = value('--tag');
    if (args.includes('--tag') && !tag) throw new Error('--tag needs a value');
    const version = checkMetadata(pkg, json('package-lock.json'), tag);
    const track = value('--track') ?? releaseChannel(version);
    if (track !== releaseChannel(version)) throw new Error(`--track ${track} does not match package version ${version} (release line ${releaseChannel(version)}); --track only supports ${RELEASE_MAJORS.map(m => `v${m}`).join(' or ')}`);
    if (args.includes('--artifacts')) {
      const dir = value('--artifacts'), platform = value('--platform');
      if (!dir || dir.startsWith('--')) throw new Error('--artifacts needs a directory');
      if (!platform) throw new Error('--artifacts needs --platform mac or linux');
      const arch = value('--arch');
      const names = assetNames(version, platform, arch);
      for (const name of names.files) if (!statSync(join(resolve(dir), name)).isFile() || statSync(join(resolve(dir), name)).size <= 0) throw new Error(`${name} is missing or empty`);
      checkFeed(readFileSync(join(resolve(dir), names.feed), 'utf8'), version, platform, name => readFileSync(join(resolve(dir), name)), arch);
    }
    console.log(`Botling ${version}: requested release checks passed`);
  }
}
