// Build the file helper from its C source and keep it as data; Electron signing must not mutate these bytes.
//
// There is no pinned hash: Botling builds the helper itself, so whatever this Xcode makes is the helper of this build (clang's output
// differs between Xcode versions, and a release must not stop for that). The runtime trusts the copy shipped inside the signed app
// (out/core/agy-file-helper.base64, read by src/core/agent/agy-helper-trust.ts) and checks the installed helper against it.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const clang = (root, file) => execFileSync('/usr/bin/clang', ['-std=c11','-D_DARWIN_C_SOURCE','-O2','-Wall','-Wextra','-Werror',join(root,'src/core/agent/agy-file-helper.c'),'-o',file]);
const codesignVerify = (file) => execFileSync('/usr/bin/codesign', ['--verify','--strict',file]);
/** `compile` and `verify` are the tools' places for tests; `platform` and `arch` are where this runs. */
export function packageAgyHelper(root, { platform = process.platform, arch = process.arch, compile = clang, verify = codesignVerify } = {}) {
  if (platform !== 'darwin' || arch !== 'arm64') return;
  mkdirSync(join(root, 'out/core'), {recursive:true});
  const stage = mkdtempSync(join(root, 'out/core/.agy-helper-'));
  try {
    const file = join(stage, 'botling-agy-file-helper');
    compile(root, file);
    verify(file);
    writeFileSync(join(root,'out/core/agy-file-helper.base64'),readFileSync(file).toString('base64'));
  } finally { rmSync(stage,{recursive:true,force:true}); }
}

/**
 * The folders under out/ whose bundle contains src/core/agent/agy-helper-trust.ts, which reads `agy-file-helper.base64` from its own
 * `__dirname`: core (2.x core process), server (botlingd run by Node) and main-v3 (the packaged Botling 3 app, which runs botlingd as
 * `<app> --botlingd`, i.e. out/main-v3/main.cjs). test/unit/agy-helper-bundles.test.ts checks this list against the real bundles.
 */
export const AGY_HELPER_BUNDLE_DIRS = ['core', 'server', 'main-v3'];
/** Puts the helper `packageAgyHelper` wrote beside every bundle that reads it. Nothing to place (not macOS arm64) leaves every folder as it is. */
export function placeAgyHelper(out) {
  const source = join(out, 'core/agy-file-helper.base64');
  if (!existsSync(source)) return;
  for (const dir of AGY_HELPER_BUNDLE_DIRS) {
    if (dir === 'core') continue;
    mkdirSync(join(out, dir), { recursive: true });
    cpSync(source, join(out, dir, 'agy-file-helper.base64'));
  }
}
