// Optional separate bundle. The published app continues to use electron-builder.config.cjs.
const { join } = require("node:path");
const daily = require("./electron-builder.config.cjs");
const appId = daily.appId + ".CorePilot";
const productName = "Botling Core Pilot";
module.exports = {
  ...daily,
  appId,
  productName,
  directories: { ...daily.directories, output: join(__dirname, "dist-pilot") },
  extraMetadata: { ...daily.extraMetadata, appId, main: "out/main-v3/pilot.cjs" },
  artifactName: "Botling-Core-Pilot-${version}-${os}-${arch}.${ext}",
  publish: null,
};
