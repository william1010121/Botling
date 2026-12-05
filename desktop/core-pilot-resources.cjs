// electron-builder ignores a resource's top-level node_modules during a directory copy.
module.exports = [
  { from: "out/core-runtime", to: "core-runtime" },
  { from: "out/core-runtime/node_modules", to: "core-runtime/node_modules", filter: ["**/*", "!.bin/**/*"] },
];
