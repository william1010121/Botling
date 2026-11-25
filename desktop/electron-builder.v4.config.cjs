// An unpacked local candidate with its own bundle identifier and no update feed.
const { join } = require("node:path");
const v3 = require("./electron-builder.v3.config.cjs");

const appId = "io.github.william1010121.Botling4Candidate";
const version = process.env.BOTLING_V4_VERSION || "4.0.0-alpha.1";
if (!/^4\.\d+\.\d+-(?:alpha|beta|rc)\.\d+$/.test(version)) {
  throw new Error("BOTLING_V4_VERSION must be a 4.x.y alpha, beta or rc version.");
}

/** @type {import("electron-builder").Configuration} */
module.exports = {
  ...v3,
  appId,
  productName: "Botling 4 Candidate",
  artifactName: "Botling-4-Candidate-${version}-${os}-${arch}.${ext}",
  directories: {
    ...v3.directories,
    output: join(process.env.BOTLING_DIST_DIR || join(__dirname, "dist"), "v4"),
  },
  extraMetadata: { ...v3.extraMetadata, appId, version, botlingV4Candidate: true },
  publish: null,
  mac: {
    ...v3.mac,
    identity: "-",
    hardenedRuntime: false,
    entitlements: undefined,
    entitlementsInherit: undefined,
    notarize: false,
  },
};
