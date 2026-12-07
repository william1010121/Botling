import { parseArgs } from 'node:util'

export function rehearsalArgs(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      'seed-pin-area': { type: 'string' },
      'seed-board': { type: 'string' },
      'board-main': { type: 'string' },
      'notes-dir': { type: 'string' },
    },
  })
  const [input, assets, target] = positionals
  const { 'seed-pin-area': pinArea, 'seed-board': board, 'board-main': boardMain, 'notes-dir': notesDir } = values
  if (positionals.length !== 3 || !input || !assets || !target || pinArea === '' || board === '' || notesDir === ''
    || (boardMain !== undefined && (!boardMain || !board))) {
    throw new Error('Use import-rehearsal.ts <export> <assets> <new-state> [--notes-dir=<dir>] [--seed-pin-area <profile>] [--seed-board <profile> [--board-main <id>]]')
  }
  return { input, assets, target, pinArea, board, boardMain, notesDir }
}
