import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';

const daemon = `
const http = require('node:http');
const fs = require('node:fs');
const mode = process.env.FIXTURE_MODE;
fs.appendFileSync('launches', process.pid + ' ' + process.env.ADHDEV_CODEX_ADAPTIVE_REASONING + '\\n');
if (mode === 'crash' || (mode === 'once' && fs.readFileSync('launches','utf8').trim().split('\\n').length === 1)) process.exit(17);
const server = http.createServer((req,res) => {
  if (mode === 'invalid') { res.writeHead(404); res.end('not health'); return; }
  if (req.url !== '/health') { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({ok:true,pid:mode==='wrongpid'?process.pid+1:process.pid}));
  if (mode==='clean') setTimeout(()=>server.close(()=>process.exit(0)),300);
});
server.listen(3847,'127.0.0.1');
process.on('SIGTERM',()=>server.close(()=>process.exit(0)));
process.on('SIGINT',()=>server.close(()=>process.exit(0)));
`;

async function fixture(t, mode) {
  const root = await mkdtemp(join(tmpdir(), 'adhdev-pc-test-'));
  await mkdir(join(root,'scripts'));
  await copyFile(new URL('./pc-server.mjs',import.meta.url),join(root,'scripts/pc-server.mjs'));
  await mkdir(join(root,'packages/daemon-standalone/dist'),{recursive:true});
  await mkdir(join(root,'packages/web-standalone/dist'),{recursive:true});
  await writeFile(join(root,'packages/daemon-standalone/dist/index.js'),daemon);
  await writeFile(join(root,'packages/web-standalone/dist/index.html'),'fixture');
  const workers = [];
  t.after(async () => {
    for (const w of workers) {
      if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill('SIGTERM');
      await w.exit;
    }
    await rm(root,{recursive:true,force:true});
  });
  function launch(env={}) {
    const child=spawn(process.execPath,[join(root,'scripts/pc-server.mjs'),'start'],{cwd:root,env:{...process.env,FIXTURE_MODE:mode,ADHDEV_CODEX_ADAPTIVE_REASONING:'1',...env}});
    const w={child,output:''};
    child.stdout.on('data',b=>w.output+=b);
    child.stderr.on('data',b=>w.output+=b);
    w.exit=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
    workers.push(w);
    return w;
  }
  async function until(w, pattern, ms=8000) {
    const deadline=Date.now()+ms;
    while (!pattern.test(w.output) && Date.now()<deadline) await wait(50);
    assert.match(w.output,pattern);
  }
  return {root,launch,until};
}

test('crash recovery, identity health, mutex, healthy idle and intentional stop', {timeout:20000,skip:process.platform==='win32'?'POSIX fixture signals; exercise on Windows separately':false}, async t=>{
  const f=await fixture(t,'once');
  const w=f.launch();
  await f.until(w,/Verified daemon health/);
  assert.match(w.output,/code=17/);
  assert.match(w.output,/Retrying in 1000ms/);
  const duplicate=f.launch();
  assert.equal((await duplicate.exit).code,1);
  assert.match(duplicate.output,/Port 3848 is busy/);
  await wait(500);
  let starts=(await readFile(join(f.root,'launches'),'utf8')).trim().split('\n');
  assert.equal(starts.length,2);
  assert.ok(starts.every(line=>line.endsWith(' 1')));
  w.child.kill('SIGTERM');
  assert.equal((await w.exit).code,0);
  assert.match(w.output,/Intentional supervisor stop/);
  assert.equal((await readFile(join(f.root,'launches'),'utf8')).trim().split('\n').length,2);
  assert.match(await readFile(join(f.root,'pc-server.log'),'utf8'),/Verified daemon health/);
});

test('occupied daemon port does not start a worker', async t=>{
  const blocker=createServer();
  await new Promise(resolve=>blocker.listen(3847,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>blocker.close(resolve)));
  const f=await fixture(t,'once');
  const w=f.launch();
  assert.equal((await w.exit).code,1);
  assert.match(w.output,/Port 3847 is busy/);
  await assert.rejects(readFile(join(f.root,'launches'),'utf8'),{code:'ENOENT'});
});

test('stop during backoff does not launch another daemon',{timeout:10000,skip:process.platform==='win32'},async t=>{
  const f=await fixture(t,'crash');
  const w=f.launch();
  await f.until(w,/Retrying in 1000ms/);
  w.child.kill('SIGTERM');
  assert.equal((await w.exit).code,0);
  assert.equal((await readFile(join(f.root,'launches'),'utf8')).trim().split('\n').length,1);
});

test('invalid health never claims ready or kills live worker',{timeout:10000,skip:process.platform==='win32'},async t=>{
  const f=await fixture(t,'invalid');
  const w=f.launch({ADHDEV_CODEX_ADAPTIVE_REASONING:'0'});
  await f.until(w,/Daemon launch/);
  await wait(1500);
  assert.doesNotMatch(w.output,/Verified daemon health|Retrying/);
  assert.match(await readFile(join(f.root,'launches'),'utf8'),/ 0\n$/);
  w.child.kill('SIGTERM');
  assert.equal((await w.exit).code,0);
});

test('matching success code but wrong PID is never accepted',{timeout:10000,skip:process.platform==='win32'},async t=>{
  const f=await fixture(t,'wrongpid');
  const w=f.launch();
  await f.until(w,/Daemon launch/);
  await wait(1500);
  assert.doesNotMatch(w.output,/Verified daemon health|Retrying/);
  w.child.kill('SIGTERM');
  assert.equal((await w.exit).code,0);
});

test('clean exit after readiness stays stopped',{timeout:10000},async t=>{
  const f=await fixture(t,'clean');
  const w=f.launch();
  assert.equal((await w.exit).code,0);
  assert.match(w.output,/Verified daemon health/);
  assert.doesNotMatch(w.output,/Retrying/);
  assert.equal((await readFile(join(f.root,'launches'),'utf8')).trim().split('\n').length,1);
});

test('repeated rapid crashes back off then stop',{timeout:25000},async t=>{
  const f=await fixture(t,'crash');
  const w=f.launch();
  assert.equal((await w.exit).code,1);
  assert.match(w.output,/Five consecutive unstable launches/);
  assert.equal((await readFile(join(f.root,'launches'),'utf8')).trim().split('\n').length,5);
  for (const delay of [1000,2000,4000,8000]) assert.match(w.output,new RegExp('Retrying in '+delay+'ms'));
});
