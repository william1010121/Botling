import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { openDatabase } from '../src/db/init.ts'
import { projects } from '../src/db/schema.ts'
import { EffectConflict, EffectLimit } from '../src/host/errors.ts'
import { append, decisionView, eventCenter, maintainEvents, resolveDecision } from '../src/surfaces/events.ts'
import type { Notice } from '../src/surfaces/input.ts'
import { once } from '../src/surfaces/receipts.ts'

const minute = 60_000
const subject = { projectId: 'research', surfaceId: 'research-os', entityId: 'charts' }
const refs = [{ surfaceId: 'chat', entityId: '1' }]

test('applies P0 escalation, P2 state transitions and per-class cooldown independent of persisted facts', () => {
  const storage = openDatabase(':memory:')
  const { db } = storage
  db.insert(projects).values({ id: subject.projectId, name: 'Research' }).run()
  const center = (after?: number) => eventCenter(db, subject.projectId, after)
  let seq = 0
  function record(at: number, notice: Notice) {
    return db.transaction((tx) => append(tx, subject,
      { producer: 'input', sourceId: 'source-' + ++seq }, notice, at * minute))
  }
  const urgent = { kind: 'incident', severity: 'urgent', incidentId: 'runaway', summary: 'GPU fault',
    evidence: refs } as const
  try {
    expect(record(0, { ...urgent, evidence: refs }).priority).toBe(0)
    const initial = center().entries[0]
    record(1, { ...urgent, evidence: refs })
    expect(center().entries[0]).toMatchObject({ count: 2, deliveryId: initial.deliveryId })
    record(2, { ...urgent, severity: 'critical', evidence: refs })
    expect(center().entries[0]).toMatchObject({ count: 1, deliveredAt: 2 * minute, severity: 'critical' })
    const escalated = center().entries[0]
    record(3, { ...urgent, evidence: refs })
    record(4, { ...urgent, severity: 'critical', evidence: refs })
    expect(center().entries[0]).toMatchObject({ count: 3, deliveryId: escalated.deliveryId, severity: 'critical' })
    record(7, { ...urgent, severity: 'critical', evidence: refs })
    expect(center().entries[0]).toMatchObject({ count: 1, deliveredAt: 7 * minute })
    record(7, { ...urgent, incidentId: 'new-incident', evidence: refs })
    expect(center().entries.filter(({ priority }) => priority === 0)).toHaveLength(2)

    const milestone = { kind: 'milestone', summary: 'New weights', state: 'ready' } as const
    expect(record(8, milestone).priority).toBe(2)
    const present = center()
    record(10, { ...milestone, summary: 'More weights' })
    expect(center(present.cursor).entries).toMatchObject([{ priority: 2, count: 2,
      payload: { summary: 'More weights' }, deliveredAt: 8 * minute }])
    const block = { kind: 'blocker', summary: 'Host unavailable', state: 'blocked' } as const
    record(11, block)
    record(12, milestone)
    record(13, block)
    expect(center().entries[0]).toMatchObject({ count: 3, deliveredAt: 11 * minute })
    record(14, { ...block, state: 'cleared' })
    expect(center().entries[0]).toMatchObject({ count: 1, deliveredAt: 14 * minute })
    record(24, milestone)
    expect(center().entries[0]).toMatchObject({ count: 1, deliveredAt: 24 * minute })
  } finally {
    storage.close()
  }
})

test('deduplicates P1 gates, applies the reminder window, supersedes and expires with durable cursors', () => {
  const storage = openDatabase(':memory:')
  const { db } = storage
  db.insert(projects).values({ id: subject.projectId, name: 'Research' }).run()
  const center = () => eventCenter(db, subject.projectId)
  const decision: Extract<Notice, { kind: 'decision' }> = {
    kind: 'decision', gate: 'last-epoch', evidence: refs, dueAt: 60 * minute,
    options: [{ id: 'yes', label: 'Approve', result: 'approved' }, { id: 'no', label: 'Reject', result: 'rejected' }],
  }
  let count = 0
  const record = (at: number, notice: Notice) => db.transaction((tx) =>
    append(tx, subject, { producer: 'input', sourceId: 'source-' + ++count }, notice, at * minute))
  try {
    expect(() => record(1, { ...decision, dueAt: 0 })).toThrow(EffectConflict)
    expect(center()).toMatchObject({ cursor: 0, entries: [], pending: [] })
    const first = record(0, decision).decisionId!
    expect(record(20, decision).decisionId).toBe(first)
    expect(center().entries[0]).toMatchObject({ count: 2, deliveredAt: 0 })
    expect(record(30, decision).decisionId).toBe(first)
    expect(center().entries[0]).toMatchObject({ count: 1, deliveredAt: 30 * minute })
    expect(() => record(31, { ...decision, dueAt: 61 * minute })).toThrow()
    const second = record(31, { ...decision, dueAt: 61 * minute, previousId: first }).decisionId!
    expect(second).not.toBe(first)
    expect(decisionView(db, subject.projectId, first)).toMatchObject({ status: 'superseded', version: 2 })
    expect(center().pending).toMatchObject([{ id: second, previousId: first }])
    expect(maintainEvents(db, 60 * minute).next).toBe(61 * minute)
    expect(maintainEvents(db, 61 * minute).expired).toMatchObject([{ id: second, status: 'expired' }])
    expect(center().pending).toEqual([])
    expect(center().entries[0]).toMatchObject({ kind: 'decision-resolved', payload: { status: 'expired' } })
    record(62, { kind: 'diagnostic', summary: 'temporary' })
    const cursor = center().cursor
    maintainEvents(db, 8 * 24 * 60 * minute)
    expect(center().cursor).toBe(cursor)
  } finally {
    storage.close()
  }
})

test('a rollback leaves no event or receipt, a committed SQLite retry returns the original sequence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'surface-sqlite-'))
  const path = join(dir, 'db.sqlite')
  const key = { projectId: subject.projectId, actor: 'socket', operation: 'event', requestId: 'write-once' }
  const execute = (db: ReturnType<typeof openDatabase>['db']) =>
    once(db, key, { text: 'x' }, (tx) => append(tx, subject, { producer: key.actor, sourceId: key.requestId },
      { kind: 'milestone', summary: 'Ready', state: 'ready' }, 10))
  let storage = openDatabase(path)
  try {
    storage.db.insert(projects).values({ id: subject.projectId, name: 'Research' }).run()
    storage.db.run(sql.raw(`CREATE TRIGGER fail_receipt BEFORE INSERT ON surface_receipts
      BEGIN SELECT RAISE(ABORT, 'simulated failure before commit'); END`))
    expect(() => execute(storage.db)).toThrow()
    expect(eventCenter(storage.db, key.projectId)).toMatchObject({ cursor: 0, entries: [] })
    storage.db.run(sql.raw('DROP TRIGGER fail_receipt'))
    const first = execute(storage.db)
    expect(first.changed).toBe(true)
    storage.close()
    storage = openDatabase(path)
    expect(execute(storage.db)).toEqual({ ...first, changed: false })
    expect(eventCenter(storage.db, key.projectId)).toMatchObject({ entries: [{ seq: first.result.seq, count: 1 }] })
  } finally {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('caps pending decisions per project and releases capacity when a decision resolves', () => {
  const storage = openDatabase(':memory:')
  const { db } = storage
  const other = { ...subject, projectId: 'other' }
  db.insert(projects).values([{ id: subject.projectId, name: 'Research' }, { id: other.projectId, name: 'Other' }]).run()
  function request(index: number, target = subject) {
    return db.transaction((tx) => append(tx, target, { producer: 'input', sourceId: 'request-' + index }, {
      kind: 'decision', gate: 'gate-' + index, evidence: refs,
      options: [{ id: 'yes', label: 'Approve', result: 'approved' }, { id: 'no', label: 'Reject', result: 'rejected' }],
    }, 0))
  }
  try {
    const first = request(0).decisionId!
    for (let index = 1; index < 128; index++) request(index)
    const before = eventCenter(db, subject.projectId)
    expect(before.pending).toHaveLength(128)
    expect(() => request(128)).toThrow(EffectLimit)
    expect(eventCenter(db, subject.projectId)).toEqual(before)
    expect(request(128, other).decisionId).toBeDefined()

    const reject = { requestId: 'reject-first', expectedVersion: 1, optionId: 'no' }
    expect(db.transaction((tx) => resolveDecision(tx, subject.projectId, first, 'local', 1,
      reject, () => {}, () => null))).toMatchObject({ status: 'rejected', version: 2 })
    expect(request(128).decisionId).toBeDefined()
    expect(eventCenter(db, subject.projectId).pending).toHaveLength(128)
  } finally {
    storage.close()
  }
})
