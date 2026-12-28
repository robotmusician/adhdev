// Run from this checkout so the bundled daemon includes this fork's policy.
import { spawnSync, spawn } from 'node:child_process';
import { existsSync, writeFileSync, readFileSync, unlinkSync, appendFileSync, statSync, renameSync } from 'node:fs';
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
const supervisorPort = 3848; // Local-only lifetime mutex across checkouts.
const logPath = join(root, 'pc-server.log');
function log(message) {
    const line = new Date().toISOString() + ' ' + message;
    console.log(line);
    try {
        if (existsSync(logPath) && statSync(logPath).size >= 1024 * 1024) {
            if (existsSync(logPath + '.1.log')) unlinkSync(logPath + '.1.log');
            renameSync(logPath, logPath + '.1.log');
        }
        appendFileSync(logPath, line + '\n');
    } catch { console.error('Could not write supervisor log.'); }
}
function fail(message) { console.error(message); process.exit(1); }
function run(bin, args) {
    const r = spawnSync(bin, args, { stdio: 'inherit', shell: win });
    if (r.status !== 0) fail('Failed: ' + bin + ' ' + args.join(' ') + '. Check installation and output above.');
}
function login(enable) {
    if (!win || !process.env.APPDATA) throw new Error('Login launch requires Windows.');
    const path = join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/Startup/ADHDev-local.cmd');
    const marker = '@rem ADHDev-local ' + script;
    if (/[%"\r\n]/.test(script + process.execPath)) throw new Error('Choose a simple checkout path.');
    if (existsSync(path) && readFileSync(path,'utf8').split('\r\n')[0] !== marker) throw new Error('Existing startup file belongs to another installation.');
    if (enable) {
        if (!existsSync(entry)) throw new Error('Run setup first.');
        writeFileSync(path, marker + '\r\n@start "ADHDev" /min "' + process.execPath + '" "' + script + '" serve\r\n');
    } else if (existsSync(path)) unlinkSync(path);
    console.log(enable ? 'Launch at Windows sign-in enabled.' : 'Launch at Windows sign-in removed.');
}
if (command === 'disable-login') { try { login(false); } catch (e) { fail(e.message); } process.exit(0); }
if (win && process.versions.node.split('.')[0] !== '22') fail('Use Node.js 22.x for Windows.');
if (command === 'enable-login') { try { login(true); } catch (e) { fail(e.message); } process.exit(0); }
if (!['start','setup','serve'].includes(command)) fail('Use setup, start, serve, enable-login or disable-login.');
// Acquire before setup: otherwise two launchers could modify the same local
// state before either daemon binds. OS releases the mutex when this process exits.
const mutex = createServer(socket => socket.destroy());
await new Promise(resolve => {
    mutex.once('error', () => fail('Port 3848 is busy. A supervisor may already be running; check before starting another.'));
    mutex.listen(supervisorPort, host, resolve);
});
async function ensureDaemonPortFree() {
    const probe = createServer();
    await new Promise((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(port, host, () => probe.close(resolve));
    });
}
try { await ensureDaemonPortFree(); }
catch { fail('Port 3847 is busy. Check for an existing server.'); }
if (command === 'setup') {
    run('git', ['submodule','update','--init','--recursive']);
    run('codex', ['login','status']);
    run('npm', ['ci']);
    run('npm', ['run','build']);
}
if (!existsSync(entry) || !existsSync('packages/web-standalone/dist/index.html')) fail('Run setup to build this checkout first.');

let child;
let stopping = false;
let failures = 0;
let loginRegistered = false;
const stopWait = new AbortController();
for (const sig of ['SIGINT','SIGTERM', ...(win ? ['SIGBREAK'] : [])]) {
    process.on(sig, () => {
        if (stopping) return;
        stopping = true;
        stopWait.abort();
        log('Intentional supervisor stop (' + sig + '); no restart.');
        if (child?.pid && child.exitCode === null && child.signalCode === null)
            child.kill(sig === 'SIGBREAK' ? 'SIGTERM' : sig);
    });
}
async function ownHealth(pid) {
    try {
        const res = await fetch(url + '/health', {signal: AbortSignal.timeout(1000), redirect:'error'});
        if (!res.ok) { await res.body?.cancel(); return false; }
        const body = await res.json();
        return body.ok === true && body.pid === pid;
    } catch { return false; }
}
while (!stopping) {
    // Never kill, adopt or replace an existing listener, even after a crash.
    try { await ensureDaemonPortFree(); }
    catch { log('Port 3847 occupied; no automatic restart. Check existing daemon.'); process.exitCode = 1; break; }
    if (stopping) break;
    const started = Date.now();
    let ready = false;
    let ended = false;
    let result;
    const monitorStop = new AbortController();
    child = spawn(process.execPath, [entry,'--host',host,'--port',String(port),'--no-open'], { stdio:'inherit', env: { ...process.env, ADHDEV_CODEX_ADAPTIVE_REASONING: process.env.ADHDEV_CODEX_ADAPTIVE_REASONING ?? '1' } });
    log('Daemon launch pid=' + (child.pid ?? 'unknown') + ', consecutive failures=' + failures);
    const end = new Promise(resolve => {
        const finish = value => {
            if (ended) return;
            ended = true;
            monitorStop.abort();
            resolve(value);
        };
        child.once('error', e => finish({code: 1, signal: null, error: e.code ?? 'spawn error'}));
        child.once('exit', (code, signal) => finish({code, signal}));
    });
    const monitor = (async () => {
        let missed = 0;
        while (!ended && !stopping) {
            const healthy = await ownHealth(child.pid);
            if (ended || stopping) return;
            if (healthy) {
                if (!ready) {
                    ready = true;
                    log('Verified daemon health at ' + url + ' (pid ' + child.pid + ')');
                    if (win && command === 'setup' && !loginRegistered) {
                        try {
                            login(true);
                            loginRegistered = true;
                        } catch (e) {
                            log('Windows sign-in launch not installed: ' + e.message + '. Daemon remains supervised.');
                        }
                    }
                } else if (missed >= 3) log('Daemon health recovered.');
                missed = 0;
            } else if (++missed === (ready ? 3 : 60)) {
                log('Daemon health unconfirmed. Process still alive; preserving workers, no forced restart.');
            }
            try { await wait(ready ? 10000 : 1000, undefined, {signal:monitorStop.signal}); }
            catch { return; }
        }
    })();
    result = await end;
    await monitor;
    child = undefined;
    log('Daemon exited code=' + result.code + ' signal=' + result.signal + (result.error ? ' error=' + result.error : ''));
    if (stopping || (ready && result.code === 0 && !result.signal)) break;
    if (ready && Date.now() - started >= 5 * 60 * 1000) failures = 0;
    if (++failures >= 5) {
        log('Five consecutive unstable launches; recovery paused. Inspect pc-server.log and console before restarting.');
        process.exitCode = 1;
        break;
    }
    const delay = Math.min(60000, 1000 * 2 ** (failures - 1));
    log('Retrying in ' + delay + 'ms.');
    try { await wait(delay, undefined, {signal:stopWait.signal}); }
    catch { break; }
}
await new Promise(resolve => mutex.close(resolve));
