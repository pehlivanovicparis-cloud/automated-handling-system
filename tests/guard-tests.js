'use strict';
// Guard tests: passphrase gate, rate limit, body cap, security headers,
// unset transitional behaviour, field caps, client-helper vm harness,
// and a no-secret sweep. Boots real servers as child processes with the
// obviously-fake fixture passphrase only (never a production value).
// DATA SAFETY: data/data.json is snapshotted (bytes + sha256) before the
// servers start and restored byte-identical after they stop, because the
// write probes below mutate state on disk. Nothing is committed/pushed.
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');

const APP_DIR = path.join(__dirname, '..');
const DATA_PATH = path.join(APP_DIR, 'data', 'data.json');
const PORT = 3325;
const UNSET_PORT = 3326;
// Obviously-fake test fixture only. Never a production value.
const FIXTURE = 'test-only-fixture';

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed += 1; console.log('ok - ' + name); }
  else { failed += 1; console.log('FAIL - ' + name + (extra ? ' :: ' + extra : '')); }
}

function request(port, method, reqPath, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method, headers: headers || {} },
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

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function waitForReady(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = async () => {
      if (Date.now() > deadline) return reject(new Error('server on ' + port + ' did not become ready'));
      try {
        const r = await request(port, 'GET', '/', {});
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

function spawnServer(port, withPassphrase) {
  const env = { ...process.env, PORT: String(port) };
  if (withPassphrase) env.APP_PASSPHRASE = FIXTURE;
  else delete env.APP_PASSPHRASE;
  const child = spawn('node', ['server.js'], { cwd: APP_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => { process.stderr.write(String(d)); });
  return child;
}

const AUTH = { 'x-app-passphrase': FIXTURE, 'Content-Type': 'application/json' };

async function serverTests() {
  const beforeBytes = fs.readFileSync(DATA_PATH);
  const beforeHash = crypto.createHash('sha256').update(beforeBytes).digest('hex');
  let child = null;
  let unsetChild = null;
  try {
    // ---- passphrase-configured server
    child = spawnServer(PORT, true);
    await waitForReady(PORT, 10000);

    const noAuth = await request(PORT, 'GET', '/api/dashboard', {});
    check('401 without header', noAuth.status === 401, 'status=' + noAuth.status);
    check('401 body shape {ok:false,error:unauthorized}', (() => { const b = parseJson(noAuth.body); return b && b.ok === false && b.error === 'unauthorized'; })(), noAuth.body);
    check('401 response carries security headers',
      noAuth.headers['x-content-type-options'] === 'nosniff' && noAuth.headers['x-frame-options'] === 'DENY'
      && noAuth.headers['content-security-policy'] === "default-src 'self'; script-src 'self'");

    const wrong = await request(PORT, 'GET', '/api/dashboard', { 'x-app-passphrase': 'wrong-value' });
    check('401 with wrong header', wrong.status === 401, 'status=' + wrong.status);
    check('401 wrong-header body shape', (() => { const b = parseJson(wrong.body); return b && b.ok === false && b.error === 'unauthorized'; })(), wrong.body);

    const good = await request(PORT, 'GET', '/api/dashboard', { 'x-app-passphrase': FIXTURE });
    check('200 with correct header', good.status === 200, 'status=' + good.status);

    const headers = good.headers;
    check('security headers on API response',
      headers['x-content-type-options'] === 'nosniff' && headers['x-frame-options'] === 'DENY'
      && headers['referrer-policy'] === 'same-origin'
      && headers['permissions-policy'] === 'camera=(), microphone=(), geolocation=()'
      && headers['content-security-policy'] === "default-src 'self'; script-src 'self'",
      JSON.stringify(headers));

    const badJson = await request(PORT, 'POST', '/api/activity', { ...AUTH, 'x-forwarded-for': 'test-guard-json' }, '{not json');
    check('invalid JSON maps to 400', badJson.status === 400, 'status=' + badJson.status);
    check('invalid JSON body shape', (() => { const b = parseJson(badJson.body); return b && b.error === 'invalid JSON'; })(), badJson.body);

    const tooLongTitle = await request(PORT, 'POST', '/api/decisions', { ...AUTH, 'x-forwarded-for': 'test-guard-caps' }, JSON.stringify({ title: 'x'.repeat(201), context: 'ok' }));
    check('title over cap rejected 400', tooLongTitle.status === 400, 'status=' + tooLongTitle.status);
    const tooLongContext = await request(PORT, 'POST', '/api/decisions', { ...AUTH, 'x-forwarded-for': 'test-guard-caps' }, JSON.stringify({ title: 'ok', context: 'x'.repeat(8001) }));
    check('context over cap rejected 400', tooLongContext.status === 400, 'status=' + tooLongContext.status);

    // 413 on a >1MiB body, distinct test IP.
    const huge = JSON.stringify({ text: 'x'.repeat(1100000), projectId: null });
    let big;
    try {
      big = await request(PORT, 'POST', '/api/activity', { ...AUTH, 'x-forwarded-for': 'test-guard-413', 'Content-Length': Buffer.byteLength(huge) }, huge);
    } catch (err) {
      big = null;
      check('413 on >1MiB body', false, 'request error: ' + err.message);
    }
    if (big) {
      check('413 on >1MiB body', big.status === 413, 'status=' + big.status + ' body=' + String(big.body).slice(0, 120));
      check('413 body shape {ok:false,error:body too large}', (() => { const b = parseJson(big.body); return b && b.ok === false && b.error === 'body too large'; })(), big.body);
    }

    // Unauthenticated writes consume no rate-limit budget: 61 of them
    // from one IP must all be 401, and an authenticated write from the
    // same IP must still succeed afterwards.
    const budgetIp = 'test-guard-401budget';
    let all401 = true;
    for (let i = 0; i < 61; i += 1) {
      const r = await request(PORT, 'POST', '/api/activity', { 'Content-Type': 'application/json', 'x-forwarded-for': budgetIp }, JSON.stringify({ text: 'unauth probe', projectId: null }));
      if (r.status !== 401) all401 = false;
    }
    check('61 unauthenticated writes all 401 (no budget consumed)', all401);
    const afterBudget = await request(PORT, 'POST', '/api/activity', { ...AUTH, 'x-forwarded-for': budgetIp }, JSON.stringify({ text: 'after unauth probes', projectId: null }));
    check('authenticated write after 61 unauthenticated writes still 201', afterBudget.status === 201, 'status=' + afterBudget.status);

    // 429 on the 61st write in one window from one test IP.
    const rlIp = 'test-guard-429';
    let saw429 = false;
    let saw429Body = false;
    let firstSixtyOk = true;
    for (let i = 1; i <= 61; i += 1) {
      const r = await request(PORT, 'POST', '/api/activity', { ...AUTH, 'x-forwarded-for': rlIp }, JSON.stringify({ text: 'rate-limit probe ' + i, projectId: null }));
      if (i <= 60 && r.status !== 201) firstSixtyOk = false;
      if (i === 61) {
        saw429 = r.status === 429;
        const b = parseJson(r.body);
        saw429Body = Boolean(b && b.ok === false && b.error === 'rate limited');
        if (!saw429) console.log('  61st write status=' + r.status + ' body=' + String(r.body).slice(0, 120));
      }
    }
    check('first 60 writes from one IP succeed', firstSixtyOk);
    check('429 on 61st write in one window', saw429);
    check('429 body shape {ok:false,error:rate limited}', saw429Body);

    // Reads are never rate-limited: a GET from the exhausted IP still 200.
    const readAfter = await request(PORT, 'GET', '/api/dashboard', { 'x-app-passphrase': FIXTURE, 'x-forwarded-for': rlIp });
    check('GET from rate-limited IP still 200 (reads not limited)', readAfter.status === 200, 'status=' + readAfter.status);

    child.kill('SIGTERM');
    await waitForExit(child);
    child = null;

    // ---- passphrase-unset server (transitional behaviour)
    unsetChild = spawnServer(UNSET_PORT, false);
    await waitForReady(UNSET_PORT, 10000);
    const unsetGet = await request(UNSET_PORT, 'GET', '/api/dashboard', {});
    check('unset: GET allowed without header', unsetGet.status === 200, 'status=' + unsetGet.status);
    const unsetPost = await request(UNSET_PORT, 'POST', '/api/activity', { 'Content-Type': 'application/json' }, JSON.stringify({ text: 'x', projectId: null }));
    check('unset: write without header is 503', unsetPost.status === 503, 'status=' + unsetPost.status);
    check('unset: 503 body shape {ok:false,error:passphrase not configured}', (() => { const b = parseJson(unsetPost.body); return b && b.ok === false && b.error === 'passphrase not configured'; })(), unsetPost.body);
    const unsetPostHeader = await request(UNSET_PORT, 'POST', '/api/activity', { 'Content-Type': 'application/json', 'x-app-passphrase': 'anything' }, JSON.stringify({ text: 'x', projectId: null }));
    check('unset: write with any header still 503', unsetPostHeader.status === 503, 'status=' + unsetPostHeader.status);
    unsetChild.kill('SIGTERM');
    await waitForExit(unsetChild);
    unsetChild = null;
  } finally {
    if (child) { child.kill('SIGTERM'); await waitForExit(child); }
    if (unsetChild) { unsetChild.kill('SIGTERM'); await waitForExit(unsetChild); }
    // Restore data.json byte-identical.
    fs.writeFileSync(DATA_PATH, beforeBytes);
    const afterHash = crypto.createHash('sha256').update(fs.readFileSync(DATA_PATH)).digest('hex');
    check('data.json restored byte-identical after tests', afterHash === beforeHash, 'before=' + beforeHash + ' after=' + afterHash);
  }
}

// ------------------------------------------------------------ client harness
class FakeElement {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.listeners = {};
    this.hidden = false;
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.className = '';
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.removed = false;
    this.focused = false;
    this.name = '';
    this.type = '';
  }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener() {}
  appendChild(c) { this.children.push(c); return c; }
  remove() { this.removed = true; }
  focus() { this.focused = true; }
  setAttribute(k, v) { this.attributes[k] = v; }
  getAttribute(k) { return this.attributes[k]; }
  querySelector() { return new FakeElement('div'); }
  querySelectorAll() { return []; }
  closest() { return null; }
}
function trigger(el, type, event) {
  (el.listeners[type] || []).forEach((fn) => fn(event || {}));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function clientHarnessTests() {
  const appJsPath = path.join(APP_DIR, 'public', 'app.js');
  const appJs = fs.readFileSync(appJsPath, 'utf8');
  const indexHtml = fs.readFileSync(path.join(APP_DIR, 'public', 'index.html'), 'utf8');

  // Static assertions on the real client source.
  check('client: exactly one fetch call site', (appJs.match(/fetch\(/g) || []).length === 1, 'count=' + (appJs.match(/fetch\(/g) || []).length);
  check('client: helper sends x-app-passphrase header', appJs.includes('x-app-passphrase'));
  check('client: helper uses sessionStorage', appJs.includes('sessionStorage'));
  check('client: helper handles 401 retry', appJs.includes('401') && appJs.includes('retried'));
  check('client: helper handles 503 passphrase-not-configured', appJs.includes('503') && appJs.includes('passphrase not configured'));
  check('client: no window.prompt', !appJs.includes('window.prompt'));
  check('client: passphrase never in localStorage', !/localStorage[^;]*appPassphrase/.test(appJs) && !/appPassphrase[^;]*localStorage/.test(appJs));
  check('client: passphrase input is type=password', /id="passphraseInput"[^>]*type="password"|type="password"[^>]*id="passphraseInput"/.test(indexHtml));
  check('client: passphrase dialog has Escape/cancel wiring', appJs.includes('passphraseCancel') && appJs.includes("key === 'Escape'"));

  // VM harness: load the REAL app.js with stubbed DOM/fetch/storage.
  const queryCache = new Map();
  const created = [];
  // Mirror the real markup: the dialogs start hidden.
  for (const sel of ['#passphraseDialog', '#confirmDialog', '#formDialog']) {
    const el = new FakeElement('div');
    el.hidden = true;
    queryCache.set(sel, el);
  }
  const sessionStore = new Map();
  const sessionStorageStub = {
    getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
    setItem: (k, v) => { sessionStore.set(k, String(v)); },
    removeItem: (k) => { sessionStore.delete(k); },
  };
  const dashboardBody = {
    projects: [], decisions: [], resolvedDecisions: [], automations: [], activity: [],
    counts: { totalProjects: 0, pendingDecisions: 0, highUrgencyPending: 0, totalAutomations: 0, activeAutomations: 0, blockedAutomations: 0, pausedAutomations: 0, running: 0, needsWord: 0, blocked: 0, idle: 0, healthy: 0 },
  };
  let fetchMode = 'setup';
  let fetchQueue = [];
  const fetchCalls = [];
  const makeResponse = (status, body) => ({
    status,
    ok: status >= 200 && status < 300,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  async function fetchStub(url, opts) {
    fetchCalls.push({ url, opts: opts || {} });
    if (fetchMode === 'setup') {
      if (url === '/api/dashboard') return makeResponse(200, dashboardBody);
      if (url === '/api/archived') return makeResponse(200, []);
      return makeResponse(404, { error: 'not found' });
    }
    const next = fetchQueue.shift();
    if (!next) throw new Error('fetch queue empty for ' + url);
    return makeResponse(next.status, next.body);
  }
  const documentStub = {
    documentElement: { dataset: {}, setAttribute() {} },
    body: new FakeElement('body'),
    querySelector: (sel) => {
      if (!queryCache.has(sel)) queryCache.set(sel, new FakeElement(sel));
      return queryCache.get(sel);
    },
    querySelectorAll: () => [],
    createElement: (tag) => { const el = new FakeElement(tag); created.push(el); return el; },
    addEventListener: () => {},
  };
  const sandbox = {
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    sessionStorage: sessionStorageStub,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: fetchStub,
    document: documentStub,
    window: { location: { href: '' } },
  };
  vm.createContext(sandbox);
  try {
    vm.runInContext(appJs, sandbox, { filename: 'app.js' });
  } catch (err) {
    check('client vm harness: app.js loads with stubs', false, err.message);
    return;
  }
  check('client vm harness: app.js loads with stubs', true);
  const apiFn = vm.runInContext('api', sandbox);
  check('client vm harness: api helper reachable', typeof apiFn === 'function');
  if (typeof apiFn !== 'function') return;
  await sleep(50); // let the initial refresh() settle on canned responses
  fetchMode = 'test';

  const dialog = () => documentStub.querySelector('#passphraseDialog');
  const input = () => documentStub.querySelector('#passphraseInput');

  // H1: stored passphrase is attached, no prompt.
  sessionStore.clear();
  sessionStorageStub.setItem('appPassphrase', FIXTURE);
  fetchQueue = [{ status: 200, body: { hello: 'world' } }];
  const callsBeforeH1 = fetchCalls.length;
  let h1 = null;
  try { h1 = await apiFn('/api/dashboard'); } catch (err) { h1 = null; check('client H1: stored passphrase attached, no prompt', false, err.message); }
  if (h1) {
    const sent = fetchCalls[callsBeforeH1] && fetchCalls[callsBeforeH1].opts.headers;
    check('client H1: stored passphrase attached, no prompt',
      h1.hello === 'world' && sent && sent['x-app-passphrase'] === FIXTURE && dialog().hidden === true);
  }

  // H2: 401 -> prompt -> retry once with the entered value.
  sessionStore.clear();
  fetchQueue = [
    { status: 401, body: { ok: false, error: 'unauthorized' } },
    { status: 200, body: { retried: true } },
  ];
  const callsBeforeH2 = fetchCalls.length;
  const p2 = apiFn('/api/dashboard');
  await sleep(30);
  check('client H2: 401 shows the passphrase prompt', dialog().hidden === false, 'hidden=' + dialog().hidden);
  input().value = FIXTURE;
  trigger(queryCache.get('#passphraseOk'), 'click');
  let h2 = null;
  try { h2 = await p2; } catch (err) { check('client H2: retry after prompt succeeds', false, err.message); }
  if (h2) {
    const retrySent = fetchCalls[callsBeforeH2 + 1] && fetchCalls[callsBeforeH2 + 1].opts.headers;
    check('client H2: retry after prompt succeeds, value stored in sessionStorage, dialog dismissed',
      h2.retried === true && sessionStorageStub.getItem('appPassphrase') === FIXTURE
      && retrySent && retrySent['x-app-passphrase'] === FIXTURE
      && dialog().hidden === true && input().value === '');
    check('client H2: exactly one retry (2 fetch calls total)', fetchCalls.length - callsBeforeH2 === 2, 'calls=' + (fetchCalls.length - callsBeforeH2));
  }

  // H3: Escape cancels, no retry, nothing stored.
  sessionStore.clear();
  fetchQueue = [
    { status: 401, body: { ok: false, error: 'unauthorized' } },
    { status: 200, body: { shouldNotBeConsumed: true } },
  ];
  const callsBeforeH3 = fetchCalls.length;
  const p3 = apiFn('/api/dashboard');
  await sleep(30);
  check('client H3: prompt shown again', dialog().hidden === false);
  trigger(input(), 'keydown', { key: 'Escape' });
  let h3Rejected = false;
  try { await p3; } catch (err) { h3Rejected = err && err.status === 401; }
  check('client H3: Escape cancels and the call rejects 401',
    h3Rejected && sessionStorageStub.getItem('appPassphrase') === null && dialog().hidden === true);
  check('client H3: no retry after Escape (exactly 1 fetch call)', fetchCalls.length - callsBeforeH3 === 1, 'calls=' + (fetchCalls.length - callsBeforeH3));

  // H4: 503 surfaces the exact server message, no prompt.
  sessionStore.clear();
  fetchQueue = [{ status: 503, body: { ok: false, error: 'passphrase not configured' } }];
  const callsBeforeH4 = fetchCalls.length;
  let h4Err = null;
  try { await apiFn('/api/activity', { method: 'POST', body: '{}' }); } catch (err) { h4Err = err; }
  check('client H4: 503 surfaces exact message passphrase not configured',
    Boolean(h4Err && h4Err.message === 'passphrase not configured' && h4Err.status === 503));
  check('client H4: no prompt and no retry on 503',
    dialog().hidden === true && fetchCalls.length - callsBeforeH4 === 1);
}

// ------------------------------------------------------------ no-secret sweep
function sweepTests() {
  const files = ['server.js', 'lib/store.js', 'public/app.js', 'public/index.html', 'vercel.json', 'api/index.js', 'package.json', 'tests/smoke-tests.js', 'tests/guard-tests.js'];
  const patterns = [
    /AKIA[0-9A-Z]{16}/,
    /ghp_[A-Za-z0-9]{20,}/,
    /gho_[A-Za-z0-9]{20,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /sk-[A-Za-z0-9]{16,}/,
    /Bearer\s+[A-Za-z0-9][A-Za-z0-9\-._~+/=]{19,}/,
  ];
  let hits = 0;
  for (const rel of files) {
    const text = fs.readFileSync(path.join(APP_DIR, rel), 'utf8');
    for (const re of patterns) {
      const m = text.match(re);
      if (m) { hits += 1; console.log('  sweep hit in ' + rel + ': ' + re + ' -> ' + String(m[0]).slice(0, 40)); }
    }
  }
  check('no-secret sweep: 0 hits in code/test files', hits === 0, 'hits=' + hits);
}

async function main() {
  await serverTests();
  await clientHarnessTests();
  sweepTests();
  console.log('guard: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
