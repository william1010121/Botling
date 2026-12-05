import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import ts from 'typescript'

const root = realpathSync.native(fileURLToPath(new URL('../src', import.meta.url)))
const ceiling = 10_000
const lineWidth = 120
const pluginCeiling = 760
const totals = new Map()
const errors = []
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

const { dependencies = {} } = manifest

function checkDependencySpecs(specifiers, location) {
  for (const [name, specifier] of Object.entries(specifiers)) {
    const path = `${location}.${name}`
    if (location.startsWith('overrides') && specifier && typeof specifier === 'object') {
      checkDependencySpecs(specifier, path)
    } else if (typeof specifier !== 'string' || !semver.validRange(specifier)) {
      errors.push(`package.json: ${path} must use a registry semver range`)
    }
  }
}

function allowed(file, specifier) {
  if (!specifier || !ts.isStringLiteralLike(specifier)) return false
  const name = specifier.text
  if (isBuiltin(name)) return true
  if (name.startsWith('./') || name.startsWith('../')) return insideSource(file, name)
  const pkg = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/')
  return Object.hasOwn(dependencies, pkg) && !name.split('/').includes('..')
}

function insideSource(file, name) {
  try {
    const target = realpathSync.native(resolve(dirname(file), name))
    const path = relative(root, target)
    return !!path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
  } catch {
    return false
  }
}

function checkImports(file, fileText) {
  const source = ts.createSourceFile(file, fileText, ts.ScriptTarget.Latest, true)
  function report(node, message) {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    errors.push(`${relative(root, file)}:${line + 1}: ${message}`)
  }
  function check(specifier, node) {
    if (!allowed(file, specifier)) report(node, 'import must resolve inside src, Node or a declared dependency')
  }
  function visit(node) {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'createRequire') {
      report(node, 'createRequire is forbidden in src')
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      const parent = node.parent
      if (!ts.isPropertyAccessExpression(parent) || !['url', 'main'].includes(parent.name.text)) {
        report(node, 'only import.meta.url and import.meta.main are allowed in src')
      }
    } else if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
      check(node.moduleSpecifier, node)
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      check(node.argument.literal, node)
    } else if (ts.isExternalModuleReference(node)) {
      check(node.expression, node)
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      check(node.arguments[0], node)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  for (const ref of source.referencedFiles) {
    if (!insideSource(file, ref.fileName)) {
      errors.push(`${relative(root, file)}: triple-slash path reference must stay inside src`)
    }
  }
}

function count(directory) {
  for (const name of readdirSync(directory)) {
    const file = join(directory, name)
    const info = lstatSync(file)
    if (info.isSymbolicLink()) {
      errors.push(`${relative(root, file)}: symlinks are forbidden in src`)
    } else if (info.isDirectory()) {
      count(file)
    } else if (info.isFile()) {
      const fileText = readFileSync(file, 'utf8')
      const lines = fileText.split(/\r\n|\n|\r/)
      if (lines.at(-1) === '') lines.pop()
      const parts = relative(root, file).split(sep)
      const module = parts.length === 1 ? '(root)' : parts[0]
      totals.set(module, (totals.get(module) ?? 0) + lines.length)
      for (const [index, line] of lines.entries()) {
        if (line.length > lineWidth) errors.push(`${relative(root, file)}:${index + 1}: exceeds ${lineWidth} characters`)
      }
      if (/\.[cm]?[jt]sx?$/.test(name)) checkImports(file, fileText)
    }
  }
}

for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides']) {
  if (Object.hasOwn(manifest, section)) checkDependencySpecs(manifest[section], section)
}
count(root)
const total = [...totals.values()].reduce((sum, lines) => sum + lines, 0)
for (const [module, lines] of [...totals].sort()) console.log(`${module}\t${lines}`)
console.log(`TOTAL\t${total} / ${ceiling}`)
if ((totals.get('plugins') ?? 0) > pluginCeiling) errors.push('Plugin host exceeds its 760-line ceiling')
if (total > ceiling) errors.push('Core exceeds its physical line ceiling')
if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
}
