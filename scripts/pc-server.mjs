// Run from this checkout so the bundled daemon includes this fork's policy.
import { spawnSync, spawn } from 'node:child_process';
import { existsSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
const script = fileURLToPath(import.meta.url);
const root = dirname(dirname(script));
process.chdir(root);
const win = process.platform === 'win32';
const command = process.argv[2] ?? 'start';
const entry = 'packages/daemon-standalone/dist/index.js';
const host = '127.0.0.1', port = 3847;
const url = 'http://' + host + ':' + port;
function fail(message) { console.error(message); process.exit(1); }
function run(bin, args) {
    const r = spawnSync(bin, args, { stdio: 'inherit', shell: win });
    if (r.status !== 0) fail('Failed: ' + bin + ' ' + args.join(' ') + '. Check installation and output above.');
}
function login(enable) {
    if (!win || !process.env.APPDATA) fail('Login launch requires Windows.');
    const path = join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/Startup/ADHDev-local.cmd');
    const marker = '@rem ADHDev-local ' + script;
    if (/[%"\r\n]/.test(script + process.execPath)) fail('Choose a simple checkout path.');
    if (existsSync(path) && readFileSync(path,'utf8').split('\r\n')[0] !== marker) fail('Existing startup file belongs to another installation.');
    if (enable) {
        if (!existsSync(entry)) fail('Run setup first.');
        writeFileSync(path, marker + '\r\n@start "ADHDev" /min "' + process.execPath + '" "' + script + '" serve\r\n');
    } else if (existsSync(path)) unlinkSync(path);
    console.log(enable ? 'Launch at Windows sign-in enabled.' : 'Launch at Windows sign-in removed.');
}
if (command === 'disable-login') { login(false); process.exit(0); }
if (win && process.versions.node.split('.')[0] !== '22') fail('Use Node.js 22.x for Windows.');
if (command === 'enable-login') { login(true); process.exit(0); }
if (!['start','setup','serve'].includes(command)) fail('Use setup, start, serve, enable-login or disable-login.');
const probe = createServer();
await new Promise(resolve => {
    probe.once('error', () => fail('Port 3847 is busy. Check for an existing server.'));
    probe.listen(port, host, () => probe.close(resolve));
});
if (command === 'setup') {
    run('git', ['submodule','update','--init','--recursive']);
    run('codex', ['login','status']);
    run('npm', ['ci']);
    run('npm', ['run','build']);
}
if (!existsSync(entry) || !existsSync('packages/web-standalone/dist/index.html')) fail('Run setup to build this checkout first.');
const child = spawn(process.execPath, [entry,'--host',host,'--port',String(port),'--no-open'], { stdio:'inherit', env: { ...process.env, ADHDEV_CODEX_ADAPTIVE_REASONING: process.env.ADHDEV_CODEX_ADAPTIVE_REASONING ?? '1' } });
child.once('error', e => fail(e.message));
child.once('exit', (code,signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const sig of ['SIGINT','SIGTERM']) process.on(sig, () => child.kill(sig));
for (let i = 0; i < 60; i++) {
    try {
        const res = await fetch(url, {signal:AbortSignal.timeout(1000),redirect:'manual'});
        await res.body?.cancel();
        if (res.status >= 200 && res.status < 500) {
            console.log('Dashboard responding at ' + url);
            if (win && command === 'setup') login(true);
            break;
        }
    } catch {}
    await wait(1000);
    if (i === 59) console.error('Startup unconfirmed. Check daemon output. No new login task registered.');
}
