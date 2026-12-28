# Cutting a release (update channels `v3` and `v4`)

> **Status (2026-12-01).** The update channel is `v` + the major of `desktop/package.json` (one rule, in
> `desktop/release-channel.cjs`, used by `electron-builder.config.cjs`, `scripts/release-check.mjs` and
> `src/main/updates.ts`). 3.x releases stay on `-v3`; **4.x releases use the new `-v4` channel**: tag `v4.x.y-v4`,
> feed `v4-mac.yml`. `release.yml` triggers on `v3.*` and `v4.*`. 3.x installs stay on `v3` and never see a v4 release.
> **The app keeps the name "Botling 3" for 4.0.0**: `productName`, `appId` (`io.github.william1010121.Botling3`) and the
> data folder ("Botling 3") do not change, so a 4.0.0 release is `Botling-3-4.0.0-mac-arm64.zip` containing `Botling 3.app`.
> Renaming would orphan user data and needs its own decision.
> Checked against `desktop/package.json`, `desktop/release-channel.cjs`, `desktop/scripts/{package,release-check}.mjs`,
> `desktop/electron-builder.config.cjs` and `.github/workflows/release.yml`.

A release is built, signed and notarized by `.github/workflows/release.yml` when a tag `v<x.y.z>-v<major>` is
pushed (for example `v3.2.2-v3`, or `v4.0.0-v4`). The workflow's `plan` job reads the tag
(`node desktop/scripts/release-check.mjs --print-plan <tag>`) and picks the track. There is no Botling 2 line in this
tree: `release-check.mjs` rejects any tag that is not `v3.x.y-v3` or `v4.x.y-v4` ("Unknown release tag"), including
`v4.0.0-v3`, `v3.2.2-v4` and bare `v4.0.0`.

## Why the tag ends in `-v<major>`

The app sets `updater.channel` to `v<major>` of its own version (`updateChannel(app.getVersion())` in
`desktop/src/main/updates.ts`, rule in `desktop/release-channel.cjs`) and `allowPrerelease = true`. A 3.x app follows `v3`,
a 4.x app follows `v4`. With a channel set, electron-updater 6.8.11 (`GitHubProvider.getLatestVersion`) takes only a
release whose tag's pre-release part is that channel, and then reads `<channel>-mac.yml` (`v3-mac.yml`, `v4-mac.yml`)
from it. A tag like `v3.2.2` is skipped and the check says "No published
versions on GitHub". `desktop/test/unit/v3-update-channel.test.ts` runs the real provider against a fake feed to show
both cases. The app's own version stays `3.2.2` (or `4.0.0`); only the tag carries the suffix (the app's release page link adds it:
`releaseUrl(version, channel)`).

## Why the release is a pre-release

- The release is marked **pre-release** and never **Latest** (`release-check.mjs` `releaseFlags`: `--prerelease --latest=false`).
  An older line that reads the Latest release's `latest-mac.yml` (GitHub's `/releases/latest` skips pre-releases) keeps
  seeing its own newest release.
- The release holds no `latest-mac.yml`; the publish job refuses a release that does, and checks afterwards
  (`release-check.mjs --published v3 --tag <tag> --release <view.json> --latest-tag <tag>`) that GitHub says the release
  is a pre-release and not Latest.

## What the build is

- Linux x64 and arm64 (unsigned): `Botling-3-<v>-linux-{x86_64,arm64}.AppImage`, `Botling-3-<v>-linux-{amd64,arm64}.deb`,
  `<channel>-linux.yml`, `<channel>-linux-arm64.yml`, `SHA256SUMS-linux-{x64,arm64}.txt`. Built by `npm run dist:linux` on one
  runner per architecture. An AppImage needs `libfuse2`; where user namespaces are restricted (Ubuntu 24.04) it runs
  without the Chromium sandbox (electron-builder's AppRun), while the `.deb` installs an AppArmor profile that allows it.
  The AppImage's desktop entry carries no `--no-sandbox` (`appImage.executableArgs: []`).
  `botlingd service install` run from an AppImage is not supported (the unit would point at the temporary mount); no UI offers it.
  The `.deb` package is `botling-desktop`, the same name 2.x used, so installing it replaces an installed 2.x `.deb`.
  The AppImage and the Mac app update themselves. A `.deb` does not: its Update button (sidebar and Settings → Updates)
  opens the release's page, where the user downloads the new `.deb`.
- macOS arm64: `Botling-3-<v>-mac-arm64.zip`, `.dmg`, `<channel>-mac.yml` (`v3-mac.yml` or `v4-mac.yml`), `SHA256SUMS.txt` (`artifactName` in
  `desktop/electron-builder.config.cjs`; `assetNames` in `release-check.mjs`). No Windows build, no
  `botling-agent` assets (that stack is gone). The artifact prefix `Botling-3-` stays on 4.x (the app is still named "Botling 3").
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
| `node scripts/release-check.mjs --published v3\|v4 --tag <tag> --release <view.json> [--latest-tag <tag>]` | checks the published release is a pre-release and not Latest |
| `npm run test:release` | `node --test scripts/release-check.test.mjs` (CI runs it) |

## Steps

1. On `main` (CI green): bump `desktop/package.json` and `desktop/package-lock.json` (both `version` fields; the lock has
   two: the top and `packages[""]`) to `x.y.z` and add a `## x.y.z` section to `CHANGELOG.md` (the workflow copies it
   into the release notes). `3.x.y` and `4.x.y` pass.
2. Push `main` first and wait until its CI run (`gh run list --workflow ci.yml --commit <sha>`) has finished with success.
   Then tag that same commit and push the tag: `git tag v4.x.y-v4 <sha> && git push origin v4.x.y-v4` (the tag is always `v<version>-v<major>`: `-v3` for 3.x, `-v4` for 4.x; the workflow triggers on `v3.*` and `v4.*`).
   The release job runs no full unit suite (about 65 minutes on macOS, and CI already runs it on this commit). Instead its `plan`
   job runs `release-check.mjs --ci-green <sha>` and fails the release when CI has no run for the tagged commit, still runs, or
   did not conclude `success`. A tag pushed before CI is green fails there, before anything is built; once CI is green, re-run
   the failed workflow run (`gh run rerun <id> -R william1010121/Botling`). A manual dispatch that only republishes an earlier
   run's artifacts skips this check.

   **What the gate requires now** (user decision 2026-12-28): every job of `.github/workflows/ci.yml`: the Ubuntu shards (with
   the release metadata, mechanical, script and shell version checks and the typecheck), the Web checks (on Ubuntu) and the
   performance budgets. **The Mac tests are not part of it for the time being**: the macOS shards and the Playwright e2e suite
   are in `.github/workflows/ci-mac.yml`, which still runs on pushes to `main`, pull requests and nightly but blocks nothing.
   If one of its jobs finishes with a real failure before you publish, do not ignore it. Say in the release report which Mac
   jobs finished for the released commit. Signing, notarization and the Mac installer checks in `release.yml` are unchanged.
   To put the Mac tests back into the gate, move those jobs back into `ci.yml`.
3. The workflow builds, signs, notarizes, verifies and creates a **draft pre-release** with the assets.
4. Look at the draft, edit the notes, then publish it as a pre-release that is not Latest:
   `gh release edit v4.x.y-v4 -R william1010121/Botling --draft=false --prerelease --latest=false`.

## 4.x specifics

- **Channel and tag.** Tag `v4.0.0-v4` (never bare `v4.0.0`, never `v4.0.0-v3`); the feed is `v4-mac.yml`. The workflow also
  refuses a release that holds any `latest-*.yml`, and `--published v4` checks the tag belongs to the planned line.
- **3.x installs never see 4.x.** They read `v3-mac.yml` on `-v3` releases. The first 4.x install is manual
  (4.x apps keep `autoDownload` off).
- **Name of the build.** `productName` ("Botling 3"), `appId` and the artifact prefix stay as they are for 4.0.0.
- **Before the first v4 tag:** push `main`, wait for CI green, then tag `v4.0.0-v4` (`package.json` is already `4.0.0`).
  A v4 release stays a pre-release draft, never Latest, like v3.
