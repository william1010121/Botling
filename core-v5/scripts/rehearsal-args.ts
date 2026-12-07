import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

export function rehearsalArgs(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      'seed-pin-area': { type: 'string' },
      'seed-plugin-data': { type: 'string' },
      'seed-board': { type: 'string' },
      'board-main': { type: 'string' },
      'notes-dir': { type: 'string' },
      'defer-sub-bots': { type: 'boolean' },
      'link-sub-bots': { type: 'string' },
    },
  })
  const [input, assets, target] = positionals
  const { 'seed-pin-area': pinArea, 'seed-plugin-data': pluginData, 'seed-board': board, 'board-main': boardMain,
    'notes-dir': notesDir, 'defer-sub-bots': deferSubBots, 'link-sub-bots': linkSubBots } = values
  if (positionals.length === 0 && linkSubBots && Object.keys(values).length === 1) return { linkOnly: linkSubBots }
  if (positionals.length !== 3 || !input || !assets || !target || pinArea === '' || pluginData === '' || board === '' || notesDir === ''
    || (boardMain !== undefined && (!boardMain || !board))
    || (linkSubBots !== undefined && (!linkSubBots || resolve(linkSubBots) !== resolve(target)))) {
    throw new Error('Use import-rehearsal.ts <export> <assets> <new-state> [--notes-dir=<dir>] '
      + '[--seed-pin-area <profile>] [--seed-plugin-data <profile>] [--seed-board <profile> [--board-main <id>]] [--defer-sub-bots] '
      + '[--link-sub-bots <new-state>], or import-rehearsal.ts --link-sub-bots <merged-state>')
  }
  return { input, assets, target, pinArea, pluginData, board, boardMain, notesDir, deferSubBots, linkSubBots }
}
