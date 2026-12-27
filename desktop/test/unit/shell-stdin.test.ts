// A command an engine runs must see the end of its input at once: nobody will ever type into it. Claude Code leaves
// fd 0 an open socket when the command holds a heredoc, so a later program that reads stdin (eza under the user's `ls`
// alias, 2026-12-27) never ended. `fake-reader` stands for such a program.
import {afterEach,describe,expect,it,vi} from 'vitest';
vi.mock('../../src/core/agent/agy-capabilities',()=>({agyWorkerRuntimeEnabled:()=>false}));
import {spawn} from 'node:child_process';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgyMcpBridge} from '../../src/core/agent/agy-mcp';
import {claudeEnvironment} from '../../src/core/agent/runner';
import {closeShellStdin} from '../../src/core/agent/shell-stdin';

const dirs:string[]=[],bridges:AgyMcpBridge[]=[];
afterEach(async()=>{
 await Promise.all(bridges.splice(0).map(b=>b.close()));
 for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});
});
function folder(){
 // The space is deliberate: the app's data folder sits under "Application Support".
 const dir=mkdtempSync(join(tmpdir(),'botling stdin '));dirs.push(dir);
 const reader=join(dir,'fake-reader');writeFileSync(reader,'#!/bin/sh\ncat >/dev/null\necho reader-done\n');chmodSync(reader,0o755);
 writeFileSync(join(dir,'input.txt'),'from-file\n');mkdirSync(join(dir,'private-profile'));
 return dir;
}

/**
 * As Claude Code runs a Bash command: the shell snapshot (`snapshot`: the user's aliases), the CLAUDE_ENV_FILE script,
 * then the command, in one shell whose stdin stays open.
 */
function asClaudeBash(command:string,cwd:string,env:Record<string,string>,shell='/bin/sh',snapshot=''):Promise<{ended:boolean;output:string}>{
 const child=spawn(shell,['-c',`${snapshot}\nif [ -n "$CLAUDE_ENV_FILE" ]; then . "$CLAUDE_ENV_FILE"; fi\neval "$1"`,'sh',command],{cwd,env,detached:true});
 let output='';child.stdout.on('data',chunk=>{output+=chunk;});
 return new Promise(done=>{
  const limit=setTimeout(()=>{process.kill(-child.pid!,'SIGKILL');done({ended:false,output});},5_000);
  child.once('close',()=>{clearTimeout(limit);done({ended:true,output});});
 });
}

describe('stdin of the commands an engine runs',()=>{
 it('claude: a reader after a heredoc ends, and heredocs, pipes and redirects still deliver',async()=>{
  const dir=folder();closeShellStdin(dir);
  const env=claudeEnvironment({CLAUDE_ENV_FILE:undefined});
  const command="cat <<'EOF'\nfrom-heredoc\nEOF\necho from-pipe | cat\ncat < input.txt\n./fake-reader";
  expect(await asClaudeBash(command,dir,env)).toEqual({ended:true,output:'from-heredoc\nfrom-pipe\nfrom-file\nreader-done\n'});
 });

 // Covers the script's effect on aliases set before it, in `sh -c`, `bash -c` with expand_aliases and `zsh -c` (those
 // present on the host). The CLI's real snapshot and command line are not run here.
 it('claude: a user alias for ls or ll is dropped, so a bare ls lists the folder',async()=>{
  const dir=folder();closeShellStdin(dir);
  const env=claudeEnvironment({CLAUDE_ENV_FILE:undefined});
  const aliases='alias ls=./fake-reader\nalias ll=./fake-reader';
  for(const shell of ['/bin/sh','/bin/bash','/bin/zsh'].filter(path=>existsSync(path))){
   const snapshot=shell.endsWith('bash')?`shopt -s expand_aliases\n${aliases}`:aliases;
   const listed=await asClaudeBash('ls',dir,env,shell,snapshot);
   expect(listed,shell).toEqual({ended:true,output:'claude-shell-env.sh\nfake-reader\ninput.txt\nprivate-profile\n'});
   const long=await asClaudeBash('ll',dir,env,shell,snapshot);
   expect(long.output,shell).toMatch(/^-.* input\.txt$/m);
  }
 });

 it('claude: a CLAUDE_ENV_FILE that is already set is kept',()=>{
  closeShellStdin(folder());
  expect(claudeEnvironment({CLAUDE_ENV_FILE:'/their/env.sh'}).CLAUDE_ENV_FILE).toBe('/their/env.sh');
 });

 it('claude: a script that cannot be written does not throw, and no CLAUDE_ENV_FILE is named',()=>{
  const dir=folder();mkdirSync(join(dir,'claude-shell-env.sh'));
  expect(()=>closeShellStdin(dir)).not.toThrow();
  expect(claudeEnvironment({CLAUDE_ENV_FILE:undefined}).CLAUDE_ENV_FILE).toBeUndefined();
 });

 it('antigravity: run_command gives a reader an end of input',async()=>{
  const dir=folder();
  // Full permission runs /bin/sh without the macOS sandbox, so this runs on the Linux test host too.
  const b=new AgyMcpBridge(dir,join(dir,'private-profile'),undefined,undefined,undefined,()=>true,undefined,[],undefined,undefined,undefined,{},[],true,5_000);
  bridges.push(b);b.beginTurn();
  const platform=Object.getOwnPropertyDescriptor(process,'platform')!;
  Object.defineProperty(process,'platform',{...platform,value:'darwin'});
  try{
   expect(await b.invoke('run_command',{command:'./fake-reader'})).toEqual({exitCode:0,output:'reader-done\n'});
  }finally{Object.defineProperty(process,'platform',platform);}
 });
});
