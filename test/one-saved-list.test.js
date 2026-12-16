// One Saved jobs list: signed in, it is the account's (/saved leads there and
// jobs saved on the device move into it); signed out, it is this device's.
// A signed-in job seeker's footer has no employer links, and the account menu
// is one scrolling row on narrow screens.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, resumeForm, decodeEmail } = require('./helpers');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8').replace(/\r\n/g, '\n');
let srv; let cookie;
before(async () => {
  srv = await startServer();
  await srv.request('/account/register', { method: 'POST', body: resumeForm({ agree: '1', name: 'Asha Rao', email: 'asha@example.in', phone: '9811100011', location: 'Hyderabad', experience: 'Fresher', skills: 'Billing' }) });
  await srv.request('/account/login', { method: 'POST', form: { email: 'asha@example.in' } });
  const mail = decodeEmail(await srv.waitForEmail((e) => e.includes('To: asha@example.in') && decodeEmail(e).includes('/account/verify/')));
  cookie = srv.cookieFrom(await srv.request(mail.match(/\/account\/verify\/[A-Za-z0-9_-]+/)[0], { method: 'POST', form: {} }));
}, { timeout: 30000 });
after(() => srv && srv.stop());
const page = async (url, c) => (await srv.request(url, { cookie: c })).text();
const move = (jobIds, opts = {}) => srv.request('/api/candidate/saved-jobs', { method: 'POST', body: JSON.stringify({ jobIds }), cookie, ...opts, headers: { 'Content-Type': 'application/json', ...opts.headers } });

test('signed in, every Saved jobs link and /saved itself lead to the account', async () => {
  const res = await srv.request('/saved', { cookie });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/account/saved');
  for (const url of ['/', '/jobs', '/account']) assert.doesNotMatch(await page(url, cookie), /<a href="\/saved"/, url);
  const mine = await page('/account/saved', cookie);
  assert.match(mine, /<section class="recent-jobs" id="recent"/, 'recently viewed is here too');
  const guest = await page('/saved');
  assert.match(guest, /<title>Saved jobs on this device/);
  assert.match(guest, /href="\/account\/login\?next=%2Faccount%2Fsaved"/);
  assert.match(await page('/jobs'), /<a href="\/saved" class="nav-saved/);
});

test('jobs saved on the device move into the account, in order and without repeats', async () => {
  assert.equal((await move(['hr-101'], { cookie: undefined })).status, 401);
  assert.equal((await move(['hr-101'], { headers: { origin: 'https://evil.example' } })).status, 403);
  await srv.request('/api/candidate/saved-jobs/hr-113', { method: 'PUT', cookie });
  const r = await (await move(['hr-102', 'hr-101', 'hr-113', 'hr-101', 'nope'])).json();
  assert.deepEqual([r.added, r.jobIds], [2, ['hr-102', 'hr-101', 'hr-113']]);
  assert.equal((await (await move('hr-101')).json()).added, 0, 'not a list');
});

test('the browser copy moves once, follows the account, and goes at sign-out', () => {
  const js = read('js/main.js');
  assert.match(js, /const mine = moved \? \[\] : readSaved\(\);/);
  assert.match(js, /if \(!savedTouched\) writeSaved\(jobIds\);/);
  assert.match(js, /if \(signedIn\) syncSaved\(\); else forgetAccountSaved\(\);/);
});

test('the footer has no employer links for a signed-in job seeker, and keeps them for visitors', async () => {
  const foot = (h) => h.slice(h.indexOf('<footer'), h.indexOf('</footer>'));
  const links = ['/post-a-job', '/hire', '/employer/register', '/employer/login'];
  for (const url of ['/account', '/jobs']) for (const l of links) assert.ok(!foot(await page(url, cookie)).includes(`href="${l}"`), `${l} on ${url}`);
  assert.match(foot(await page('/account', cookie)), /href="\/account">My account</);
  for (const l of links) assert.ok(foot(await page('/jobs')).includes(`href="${l}"`), l);
});

test('the account menu is one scrolling row below 1080px, with the quick links folded', () => {
  const css = read('css/style.css');
  const narrow = css.slice(css.indexOf('Job-seeker account: a slim bar'));
  assert.match(narrow, /\.portal \.acct-side \.admin-nav \{ flex-wrap: nowrap;/);
  assert.match(narrow, /\.portal \.acct-side \.admin-nav-tabs \{ flex-wrap: nowrap; \}/);
  assert.match(read('js/main.js'), /narrowConsole\.addEventListener\('change', foldTools\)/);
});
