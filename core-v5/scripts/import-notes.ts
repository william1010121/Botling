import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const MiB = 1024 * 1024
const image = /^(?=.{1,201}$)[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|svg)$/i

function directory(path: string) {
  const info = lstatSync(path)
  if (!info.isDirectory()) throw new Error('The staged Note folder must be a real directory')
  return { path: realpathSync.native(path), dev: info.dev, ino: info.ino }
}

function sameFolder(path: string, expected: ReturnType<typeof directory>) {
  const actual = directory(path)
  if (expected.path !== actual.path || expected.dev !== actual.dev || expected.ino !== actual.ino) {
    throw new Error('The staged Note folder changed')
  }
}

function verifyDatabase(file: string) {
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true })
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all()
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok' ||
        !db.prepare("SELECT rev, mode, exported_text FROM notes WHERE id = 'note'").get()) {
      throw new Error('Invalid staged Note database')
    }
    db.prepare('SELECT id, rev, parent, sort_key FROM blocks LIMIT 0').all()
    db.prepare('SELECT id, rev, branch_id, sort_key FROM routes LIMIT 0').all()
  } finally { db.close() }
}

export function importNote(root: string, state: string, id: string, read: (path: string, limit: number, checkParent?: () => void) => Buffer) {
  if (!/^v3-[0-9a-f]{48}$/.test(id)) throw new Error('Invalid staged Note project ID')
  const sourceRoot = directory(root)
  const source = join(sourceRoot.path, id)
  if (!lstatSync(source, { throwIfNoEntry: false })) return null
  const folder = directory(source)
  const notes = join(state, 'notes')
  mkdirSync(notes, { mode: 0o700, recursive: true })
  const target = join(notes, id)
  mkdirSync(target, { mode: 0o700 })

  function copy(from: string, to: string, limit: number, checkAssetFolder?: () => void) {
    const checkParents = () => {
      sameFolder(root, sourceRoot)
      sameFolder(source, folder)
      checkAssetFolder?.()
    }
    const bytes = read(from, limit, checkParents)
    checkParents()
    writeFileSync(to, bytes, { flag: 'wx', mode: 0o600 })
    return createHash('sha256').update(bytes).digest('hex')
  }

  const markdown = copy(join(source, 'note.md'), join(target, 'note.md'), 16 * MiB)
  const database = join(source, 'note.db')
  const databaseExists = !!lstatSync(database, { throwIfNoEntry: false })
  const wal = join(source, 'note.db-wal')
  if (lstatSync(wal, { throwIfNoEntry: false }) || lstatSync(join(source, 'note.db-journal'), { throwIfNoEntry: false })) {
    throw new Error('Stage a checkpointed or online backup of note.db before importing')
  }
  const databaseHash = databaseExists ? copy(database, join(target, 'note.db'), 256 * MiB) : null
  if (databaseExists) verifyDatabase(join(target, 'note.db'))

  const assetDir = join(source, 'note-assets')
  const assets: { name: string; sha256: string }[] = []
  if (lstatSync(assetDir, { throwIfNoEntry: false })) {
    const files = directory(assetDir)
    const output = join(target, 'note-assets')
    mkdirSync(output, { mode: 0o700 })
    for (const name of readdirSync(files.path).sort()) {
      if (name.startsWith('.')) continue
      if (!image.test(name)) throw new Error('Invalid staged Note asset name')
      const sha256 = copy(join(assetDir, name), join(output, name), 20 * MiB,
        () => sameFolder(assetDir, files))
      assets.push({ name, sha256 })
    }
  }
  return { markdown, database: databaseHash, assets }
}
