// Math, 2026-11-06 10:32: asked for a report, the Antigravity head handed off "Generate professional HTML report page
// ... Follow results rule: starts with <!doctype html><meta charset="utf-8">, styles inline", and only used ReportSpec
// once the user insisted. Its results rule said reports go into a hand-written single-file page, ahead of the report
// page rule that says never hand-written HTML: the head followed the first. With the report rule told, the results
// rule must send report pages its way, for the head and for the workers it briefs.
import {expect,it} from 'vitest';
import {botPrompts,desktopPrompts} from '../../src/core/prompts';
import {reportSlots} from '../report-section';

const docs='/Users/x/Library/Application Support/Botling 3/core/plugin-guides/botling.report/skills/report/guide.md';
const HAND_WRITTEN='go into one HTML page: a single file with its styles inline';

for(const engine of ['agy','codex','claude'] as const) it(`${engine}: the results rule sends report pages to the free-form shell + build command, for the head and its workers`,()=>{
 const profile={name:'Math',role:'bot' as const,folder:'/Users/x/docs/Math',memoryPath:'.bot/memory.md',job:null};
 const prompts=desktopPrompts(botPrompts({profile,engine}),profile,engine,true,reportSlots({command:"'/Applications/Botling 3.app/Contents/MacOS/Botling 3' --build-report",docs}));
 for(const text of [prompts.system,prompts.codexWorkerSystem]){
  expect(text).not.toContain(HAND_WRITTEN);
  expect(text).not.toContain('ReportSpec');
  expect(text).toContain('A report page is written as free-form HTML in Botling' + "'s shell");
  expect(text).toContain(`it reads '${docs}'`);
 }
});

it('without the report plugin the results rule keeps the local HTML page wording (but still no .md results)',()=>{
 const profile={name:'Math',role:'bot' as const,folder:'/Users/x/docs/Math',memoryPath:'.bot/memory.md',job:null};
 const base=botPrompts({profile,engine:'agy'});
 const system=desktopPrompts(base,profile,'agy',true,reportSlots(null)).system;
 expect(system).toContain('single HTML file');
 expect(system).not.toContain('ReportSpec v2 JSON');
 expect(system).not.toContain('<english-file-name>.md');
});
