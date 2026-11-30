'use strict';
// Smoke tests: boot the real server as a child process (fixture
// passphrase only), check the homepage and the read-shape API routes.
// Read-only: no write route is called, so data/data.json is untouched.
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const APP_DIR = path.join(__dirname, '..');
const PORT = 3325;
// Obviously-fake test fixture only. Never a production value.
const FIXTURE = 'test-only-fixture';

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed += 1; console.log('ok - ' + name); }
  else { failed += 1; console.log('FAIL - ' + name + (extra ? ' :: ' + extra : '')); }
}

function request(method, reqPath, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: reqPath, method, headers: headers || {} },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function waitForReady(child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = async () => {
      if (Date.now() > deadline) return reject(new Error('server did not become ready'));
      try {
        const r = await request('GET', '/', {});
        if (r.status === 200) return resolve();
      } catch { /* not up yet */ }
      setTimeout(tick, 100);
    };
    tick();
  });
}

function waitForExit(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000);
  });
}

async function main() {
  const child = spawn('node', ['server.js'], {
    cwd: APP_DIR,
    env: { ...process.env, PORT: String(PORT), APP_PASSPHRASE: FIXTURE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => { process.stderr.write(String(d)); });
  try {
    await waitForReady(child, 10000);

    const home = await request('GET', '/', {});
    check('homepage 200', home.status === 200, 'status=' + home.status);
    check('homepage title', home.body.includes('<title>Automated Handling System</title>'));
    check('homepage security headers', home.headers['x-content-type-options'] === 'nosniff'
      && home.headers['x-frame-options'] === 'DENY'
      && home.headers['referrer-policy'] === 'same-origin'
      && home.headers['permissions-policy'] === 'camera=(), microphone=(), geolocation=()'
      && home.headers['content-security-policy'] === "default-src 'self'; script-src 'self'",
      JSON.stringify(home.headers));

    const appJs = await request('GET', '/app.js', {});
    check('app.js 200', appJs.status === 200, 'status=' + appJs.status);

    const noAuth = await request('GET', '/api/dashboard', {});
    check('dashboard without header is 401', noAuth.status === 401, 'status=' + noAuth.status);
    check('dashboard 401 body shape', (() => { try { const b = JSON.parse(noAuth.body); return b.ok === false && b.error === 'unauthorized'; } catch { return false; } })(), noAuth.body);

    const dash = await request('GET', '/api/dashboard', { 'x-app-passphrase': FIXTURE });
    check('dashboard with fixture header 200', dash.status === 200, 'status=' + dash.status);
    let dashBody = null;
    try { dashBody = JSON.parse(dash.body); } catch { dashBody = null; }
    check('dashboard shape (projects/decisions/automations/counts)',
      dashBody && Array.isArray(dashBody.projects) && Array.isArray(dashBody.decisions)
      && Array.isArray(dashBody.automations) && dashBody.counts && typeof dashBody.counts.totalProjects === 'number',
      dash.body.slice(0, 200));
    check('dashboard security headers', dash.headers['x-content-type-options'] === 'nosniff'
      && dash.headers['content-security-policy'] === "default-src 'self'; script-src 'self'");

    const exp = await request('GET', '/api/export?format=json', { 'x-app-passphrase': FIXTURE });
    check('export json 200 with fixture header', exp.status === 200, 'status=' + exp.status);
    let expBody = null;
    try { expBody = JSON.parse(exp.body); } catch { expBody = null; }
    check('export json shape', expBody && Array.isArray(expBody.projects) && Array.isArray(expBody.decisions));

    const expMd = await request('GET', '/api/export?format=md', { 'x-app-passphrase': FIXTURE });
    check('export md 200', expMd.status === 200, 'status=' + expMd.status);
    check('export md header + snapshot warning',
      expMd.body.includes('# Automated Handling System') && expMd.body.includes('not live data'));
  } finally {
    child.kill('SIGTERM');
    await waitForExit(child);
  }
  console.log('smoke: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
