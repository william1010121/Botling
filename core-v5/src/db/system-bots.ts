export const systemBots = [
  { id: 'main', name: 'Main bot', role: 'main' },
  { id: 'maintainer', name: 'Maintainer', role: 'maintainer' },
] as const

export function reservedBotId(id: string) {
  return systemBots.some((bot) => bot.id === id)
}
