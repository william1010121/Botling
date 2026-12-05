// Optional separate bundle. The published app continues to use electron-builder.config.cjs.
const { join } = require("node:path");
const corePilotResources = require("./core-pilot-resources.cjs");
const daily = require("./electron-builder.config.cjs");
const appId = daily.appId + ".CorePilot";
const productName = "Botling Core Pilot";
module.exports = {
  ...daily,
  appId,
  productName,
  directories: { ...daily.directories, output: process.env.BOTLING_DIST_DIR || join(__dirname, "dist-pilot") },
  files: ["package.json", "out/main-v3/pilot.cjs", "out/preload/pilot.cjs", "out/pilot/**/*", "!node_modules/**/*"],
  extraResources: corePilotResources,
  extraMetadata: { ...daily.extraMetadata, appId, main: "out/main-v3/pilot.cjs" },
  artifactName: "Botling-Core-Pilot-${version}-${os}-${arch}.${ext}",
  publish: null,
};
