import { z } from 'zod';

export type Lang = 'zh-Hant' | 'en';

/** One status vocabulary for diagram nodes and sequence messages; the colour comes from the theme, never from the bot. */
export const statusEnum = z.enum(['done', 'active', 'pending', 'blocked', 'risk', 'unverified', 'skipped'])
  .describe('done=完成(green) active=進行中(blue) pending=待處理(orange) blocked=受阻(red) risk=有風險(red) unverified=未驗證(grey) skipped=略過(faint)');
export type Status = z.infer<typeof statusEnum>;
export type Tone = 'good' | 'warn' | 'bad' | 'info' | 'neutral';

export const labels = {
  'zh-Hant': { status: { done: '完成', active: '進行中', pending: '待處理', blocked: '受阻', risk: '有風險', unverified: '未驗證', skipped: '略過' } as Record<Status, string> },
  en: { status: { done: 'Done', active: 'In progress', pending: 'Pending', blocked: 'Blocked', risk: 'At risk', unverified: 'Unverified', skipped: 'Skipped' } as Record<Status, string> },
};

/** Status → tone class used by the stylesheet (colour lives only in CSS). */
export const statusTone: Record<Status, Tone> = { done: 'good', active: 'info', pending: 'warn', blocked: 'bad', risk: 'bad', unverified: 'neutral', skipped: 'neutral' };
