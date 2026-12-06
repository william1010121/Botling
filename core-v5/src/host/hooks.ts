import { z } from 'zod'
import { recordEngineUsage } from '../db/store.ts'
import type { Database } from '../db/init.ts'
import type { Engine, Role, TurnResult, UsageEvent } from '../engines/adapter.ts'
import { within } from '../engines/process.ts'
import type { PluginHost } from '../plugins/host.ts'
import type { HookEvent } from '../plugins/manifest.ts'
import type { EffectBroker } from './broker.ts'
import { byteBudget, fsRead } from './input.ts'

type Target = ReturnType<PluginHost['hookTargets']>[number]
type HookResult = { manifest: Target['manifest']; output: unknown; live: () => boolean }
type Turn = { projectId: string; role: Role; messageId?: number; workerId?: string }
const limit = 16 * 1024
const text = z.string().transform((value) =>
  value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim())
const addition = z.object({
  promptPrefix: text.optional(), systemAppend: text.optional(), systemPrompt: text.optional(),
})
const fsRequest = z.object({ hostEffects: z.tuple([fsRead]) })

function clipReply(reply: string) {
  const bytes = Buffer.from(reply.slice(0, limit + 1))
  let end = Math.min(bytes.length, limit)
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString('utf8', 0, end)
}

export class TurnHooks {
  readonly #pending = new Set<Promise<void>>()
  #closed = false
  readonly #host: Readonly<Pick<PluginHost, 'hookTargets'>>
  readonly #broker: Readonly<Pick<EffectBroker, 'hookAuthority' | 'invoke'>>
  readonly #db: Database
  readonly #changed: (projectId: string) => void

  constructor(host: PluginHost, broker: EffectBroker, db: Database, changed: (projectId: string) => void) {
    this.#host = host
    this.#broker = broker
    this.#db = db
    this.#changed = changed
  }

  async close() {
    this.#closed = true
    await Promise.all(this.#pending)
  }

  beforeTurn(input: Turn & { text: string }, live: () => boolean) {
    // Assemble at the point of use, since grants can change while sibling hooks finish.
    return this.#run('beforeTurn', input, live)?.then((results) => () => this.#additions(results))
  }

  #additions(results: readonly (HookResult | undefined)[]) {
    const prompt: string[] = []
    const system: string[] = []
    let bytes = 0
    for (const result of results) {
      if (!result?.live()) continue
      const { manifest, output } = result
      const value = addition.safeParse(output).data
      const guides = manifest.guides?.map(({ file }) => 'Guide ' + JSON.stringify(file)) ?? []
      const skills = manifest.skills?.map(({ file }) => 'Skill ' + JSON.stringify(file)) ?? []
      const assets = [...guides, ...skills]
      const instructions = value?.systemAppend ?? value?.systemPrompt
      const section = [
        ...(assets.length ? ['Resources from ' + manifest.pluginId, ...assets] : []),
        ...(instructions ? [instructions] : []),
      ].join('\n')
      const next = Buffer.byteLength(JSON.stringify([value?.promptPrefix ?? '', section])) + 2
      if (next > limit || bytes + next > 2 * limit) continue
      bytes += next
      if (value?.promptPrefix) prompt.push(value.promptPrefix)
      if (section) system.push(section)
    }
    return { promptPrefix: prompt.join('\n\n'), systemAppend: system.join('\n\n') }
  }

  afterTurn(input: Turn, result: TurnResult, reply = result.status === 'completed' ? result.text : undefined) {
    const replyText = reply === undefined ? undefined : clipReply(reply)
    this.#background('afterTurn', { ...input, status: result.status, replyText })
  }

  usage(input: Turn & { engine: Engine; model?: string }, { type: _type, ...tokens }: UsageEvent) {
    const usage = { ...input, ...tokens, timestamp: Date.now() }
    try {
      recordEngineUsage(this.#db, usage)
      this.#changed(input.projectId)
    } catch {
      console.error('Engine usage could not be recorded')
    }
    this.#background('onUsage', usage)
  }

  #background(event: 'afterTurn' | 'onUsage', input: Turn) {
    const job = this.#run(event, input)?.then(() => {}, () => {})
    if (!job) return
    this.#pending.add(job)
    void job.then(() => this.#pending.delete(job))
  }

  #run(event: HookEvent, input: Turn, running = () => true) {
    if (this.#closed) return
    const targets = this.#host.hookTargets(input.projectId, event).flatMap((target) => {
      const { manifest, invocation, handler } = target
      if (!handler && (event !== 'beforeTurn' || (!manifest.guides?.length && !manifest.skills?.length))) return []
      try {
        const granted = this.#broker.hookAuthority(invocation)
        const live = () => running() && invocation.live() && !!granted?.()
        return live() ? [{ ...target, live }] : []
      } catch {
        return []
      }
    })
    if (!targets.length) return
    return Promise.all(targets.map(async ({ manifest, invocation, handler, live }) => {
      try {
        let output: unknown
        if (handler) {
          const deadline = performance.now() + 1_500
          const run = (effects?: readonly unknown[]) => {
            const remaining = deadline - performance.now()
            if (remaining <= 0) throw new Error('Plugin hook timed out')
            return within(Promise.resolve().then(() => live() ? handler(input, effects) : undefined), remaining)
          }
          let read = false
          output = await this.#broker.invoke({ ...invocation, live }, async () => {
            const result = await run()
            read = event === 'beforeTurn' && fsRequest.safeParse(result).success
            if (event === 'beforeTurn' && result && typeof result === 'object' && 'hostEffects' in result) {
              const { hostEffects, ...fields } = result
              const additions = addition.safeParse(fields).data
              if (additions && (additions.promptPrefix || additions.systemAppend || additions.systemPrompt)) {
                return { hostEffects, value: additions }
              }
            }
            return result
          })
          if (!live()) return
          if (output && typeof output === 'object' && 'effects' in output &&
              Array.isArray(output.effects) && 'value' in output) {
            const resolved = read ? await run(output.effects) : output.value
            output = live() ? resolved : undefined
          }
        }
        return { manifest, output: byteBudget(output ?? null, limit) ? output : undefined, live }
      } catch {
        console.error('Plugin hook failed:', manifest.pluginId, event)
        return undefined
      }
    }))
  }
}
