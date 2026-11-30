# Cutting a release (the `v3` update channel)

> **Status (2026-12-01).** `desktop/package.json` is at `4.0.0`, but on this base `release-check.mjs`
> (`checkMetadata`, `releaseTrack`) and `package.mjs` (`assertV3ReleaseVersion`) accept only `3.x.y`, and
> `.github/workflows/release.yml` triggers only on tags `v3.*`. A `4.0.0` release build is therefore refused today.
> Card **T5** adds acceptance of the 4.x version line to `release-check.mjs` and `package.mjs`; this page describes
> the 3.x steps as they are and marks what changes. Tag shape, artifact names and `v3-mac.yml` do **not** change
> (installed apps read that feed). The workflow's `tags: ['v3.*']` trigger is not covered by T5: see "Open for 4.x".
> Everything below was checked against `desktop/package.json`, `desktop/scripts/{package,release-check}.mjs`,
> `desktop/electron-builder.config.cjs` and `.github/workflows/release.yml` on this base.

A release is built, signed and notarized by `.github/workflows/release.yml` when a tag `v<x.y.z>-v3` is
pushed (for example `v3.2.2-v3` for version 3.2.2). The workflow's `plan` job reads the tag
(`node desktop/scripts/release-check.mjs --print-plan <tag>`) and picks the line. There is no Botling 2 line in this
tree: `release-check.mjs` rejects any tag that is not `v3.x.y-v3` ("Unknown release tag").

## Why the tag ends in `-v3`

The app sets `updater.channel = "v3"` and `allowPrerelease = true` (`desktop/src/main/updates.ts`, `UPDATE_CHANNELS`). With a channel
set, electron-updater 6.8.11 (`GitHubProvider.getLatestVersion`) takes only a release whose tag's pre-release part is
that channel, and then reads `v3-mac.yml` from it. A tag like `v3.2.2` is skipped and the check says "No published
versions on GitHub". `desktop/test/unit/v3-update-channel.test.ts` runs the real provider against a fake feed to show
both cases. The app's own version stays `3.2.2`; only the tag carries the suffix (the app's release page link adds it:
`releaseUrl(version, channel)`).

## Why the release is a pre-release

- The release is marked **pre-release** and never **Latest** (`release-check.mjs` `releaseFlags`: `--prerelease --latest=false`).
  An older line that reads the Latest release's `latest-mac.yml` (GitHub's `/releases/latest` skips pre-releases) keeps
  seeing its own newest release.
- The release holds no `latest-mac.yml`; the publish job refuses a release that does, and checks afterwards
  (`release-check.mjs --published v3 --tag <tag> --release <view.json> --latest-tag <tag>`) that GitHub says the release
  is a pre-release and not Latest.

## What the build is

- macOS arm64 only: `Botling-3-<v>-mac-arm64.zip`, `.dmg`, `v3-mac.yml`, `SHA256SUMS.txt` (`artifactName` in
  `desktop/electron-builder.config.cjs`; `assetNames` in `release-check.mjs`). No Windows or Linux build, no
  `botling-agent` assets (that stack is gone). The artifact prefix `Botling-3-` stays on 4.x.
- Packaged with `npm run dist:mac` (`node scripts/package.mjs --mac`), configured by `desktop/electron-builder.config.cjs`
  (the only builder config). `npm run dist:dir` builds the unpacked app only (`--dir`). `package.mjs` still accepts
  `--v3` as a harmless no-op. `BOTLING_RELEASE_BUILD=1` (the release workflow sets it) makes `package.mjs` refuse a
  `package.json` version outside the accepted line (`assertV3ReleaseVersion`). A developer's local build is never
  checked. There is no `electron-builder.v3.config.cjs`, no `dist:mac:v3` script and no `BOTLING_V3_VERSION`:
  `release-check.test.mjs` asserts the workflow names none of them.
- The `botlingDevTrial` key is no longer in `desktop/package.json` or the builder config; the release workflow does not
  use it.
- Signing and notarization read the environment (`desktop/electron-builder.config.cjs`, `package.mjs`):
  `CSC_LINK` + `CSC_KEY_PASSWORD` (or `CSC_NAME`) sign with a Developer ID certificate; `APPLE_API_KEY`,
  `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` (or `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`, or
  `APPLE_KEYCHAIN` + `APPLE_KEYCHAIN_PROFILE`) notarize. Without a certificate the build is ad-hoc signed and not
  notarized; a tag build in CI needs them. `BOTLING_SIGN_TEAM_ID` overrides the team `package.mjs` auto-detects locally.

## Commands that exist

| Command (from `desktop/`) | What |
|---|---|
| `npm run build` | bundles `out/` (`node build.mjs`) |
| `npm run dist:dir` / `npm run dist:mac` | unpacked app / signed-or-ad-hoc mac build (`scripts/package.mjs`), never publishes |
| `npm run release:check` | `node scripts/release-check.mjs`: version, lockfile and (with `--tag <tag>`) tag agree |
| `node scripts/release-check.mjs --print-plan <tag>` | prints `track`, `version`, `release_flags` for the workflow |
| `node scripts/release-check.mjs --ci-green <sha> --runs <runs.json>` | fails unless CI concluded `success` for that commit |
| `node scripts/release-check.mjs --artifacts <dir> --platform mac` | checks the zip, dmg and the update feed's checksums |
| `node scripts/release-check.mjs --published v3 --tag <tag> --release <view.json> [--latest-tag <tag>]` | checks the published release is a pre-release and not Latest |
| `npm run test:release` | `node --test scripts/release-check.test.mjs` (CI runs it) |

## Steps

1. On `main` (CI green): bump `desktop/package.json` and `desktop/package-lock.json` (both `version` fields; the lock has
   two: the top and `packages[""]`) to `x.y.z` and add a `## x.y.z` section to `CHANGELOG.md` (the workflow copies it
   into the release notes). On this base only `3.x.y` passes; after card T5, `4.x.y` passes too.
2. Push `main` first and wait until its CI run (`gh run list --workflow ci.yml --commit <sha>`) has finished with success.
   Then tag that same commit and push the tag: `git tag v3.x.y-v3 <sha> && git push origin v3.x.y-v3` (the tag is always `v<version>-v3`; the workflow's trigger is `tags: ['v3.*']`).
   The release job runs no full unit suite (about 65 minutes on macOS, and CI already runs it on this commit). Instead its `plan`
   job runs `release-check.mjs --ci-green <sha>` and fails the release when CI has no run for the tagged commit, still runs, or
   did not conclude `success`. A tag pushed before CI is green fails there, before anything is built; once CI is green, re-run
   the failed workflow run (`gh run rerun <id> -R william1010121/Botling`). A manual dispatch that only republishes an earlier
   run's artifacts skips this check.
3. The workflow builds, signs, notarizes, verifies and creates a **draft pre-release** with the assets.
4. Look at the draft, edit the notes, then publish it as a pre-release that is not Latest:
   `gh release edit v3.x.y-v3 -R william1010121/Botling --draft=false --prerelease --latest=false`.

## Open for 4.x

- **Workflow trigger and tag.** `release.yml` triggers on `tags: ['v3.*']`, and `release-check.mjs` accepts only the
  pattern `v3.<n>.<n>-v3` for a tag. Card T5 widens the *version* check, not the tag pattern. Version `4.0.0` with the
  channel suffix would be tag `v4.0.0-v3`, which neither the trigger nor `releaseTrack` accepts. Needs a decision:
  keep a `v3.*`-shaped tag line for 4.x, or widen the trigger and `releaseTrack` (and rename nothing else).
- **Name of the build.** `productName` ("Botling 3"), `appId` and the artifact prefix stay as they are; the update feed
  `v3-mac.yml` must keep its name so installed apps find it.
