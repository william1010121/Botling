import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

test('LOC gate rejects indirect resolution, non-registry dependencies and packed source lines', () => {
  const root = mkdtempSync(join(tmpdir(), 'core-loc-'))
  try {
    mkdirSync(join(root, 'src'))
    mkdirSync(join(root, 'scripts'))
    mkdirSync(join(root, 'src', 'plugins'))
    writeFileSync(join(root, 'src', 'plugins', 'fixture.ts'), '// plugin line\n'.repeat(761))
    copyFileSync(new URL('../scripts/check-loc.mjs', import.meta.url), join(root, 'scripts', 'check-loc.mjs'))
    symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(root, 'node_modules'), 'dir')
    writeFileSync(join(root, 'src', 'fixture.ts'), [
      "import { createRequire as load } from 'node:module'",
      "const local = import.meta.resolve('./fixture.ts')",
      "const indirect = import.meta['resolve']",
      '// ' + 'x'.repeat(118),
    ].join('\n'))
    const dependencies = {
      fileDep: 'file:../desktop', linkDep: 'link:../Web', workspaceDep: 'workspace:*',
      gitDep: 'git+https://example.com/repo.git', shorthandDep: 'owner/repo',
      validDep: '^1.2.3',
    }
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies,
      devDependencies: { devDep: 'git@github.com:owner/repo.git' },
      optionalDependencies: { optionalDep: '../desktop' },
      peerDependencies: { peerDep: 'github:owner/repo' },
      overrides: { validDep: { nested: 'file:../Web' } },
    }))

    const result = spawnSync(process.execPath, ['scripts/check-loc.mjs'], { cwd: root, encoding: 'utf8', timeout: 3_000 })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('fixture.ts:1: createRequire is forbidden')
    for (const line of [2, 3]) {
      expect(result.stderr).toContain(`fixture.ts:${line}: only import.meta.url and import.meta.main are allowed`)
    }
    expect(result.stderr).toContain('fixture.ts:4: exceeds 120 characters')
    expect(result.stderr).toContain('Plugin host exceeds its 760-line ceiling')
    for (const name of [
      'dependencies.fileDep', 'dependencies.linkDep', 'dependencies.workspaceDep', 'dependencies.gitDep',
      'dependencies.shorthandDep', 'devDependencies.devDep', 'optionalDependencies.optionalDep',
      'peerDependencies.peerDep', 'overrides.validDep.nested',
    ]) {
      expect(result.stderr).toContain(`package.json: ${name} must use a registry semver range`)
    }
    expect(result.stderr).not.toContain('package.json: dependencies.validDep')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
