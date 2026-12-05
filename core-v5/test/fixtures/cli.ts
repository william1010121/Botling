import { fileURLToPath } from 'node:url'

export const fixture = (engine: string) =>
  [process.execPath, fileURLToPath(new URL('./engine.mjs', import.meta.url)), engine] as const
