// The ONE place that says which update channel a Botling release line follows: channel `v<major>`, from the major
// version of package.json. Read by electron-builder.config.cjs (publish.channel, so the feed is `v<major>-mac.yml`),
// scripts/release-check.mjs (tag shape, asset names, workflow plan) and src/main/updates.ts (what the installed app
// follows), so a 3.x build stays on `v3` and a 4.x build moves to `v4` without a second hard-coded name.
// electron-updater, with a channel set, only takes a GitHub release whose tag's pre-release part is that channel
// (`v4.0.0-v4`), which is why installed 3.x apps (channel `v3`) never see a 4.x release.
"use strict";

/** The major versions a release build may carry in package.json: each is its own update channel (the one place to change
 * when the line moves on). A tag, a feed name or a channel for any other major is refused by release-check.mjs. */
const RELEASE_MAJORS = [3, 4];

/** The major of a `<major>.<minor>.<patch>[-pre]` version, or null when it does not start like one. */
const versionMajor = (version) => {
  const match = /^(\d{1,6})\.\d+\.\d+/.exec(typeof version === "string" ? version : "");
  return match ? Number(match[1]) : null;
};

/** The update channel of a version (`4.0.0` -> `v4`), or null when the version has no major. */
const releaseChannel = (version) => {
  const major = versionMajor(version);
  return major === null ? null : `v${major}`;
};

module.exports = { RELEASE_MAJORS, versionMajor, releaseChannel };
