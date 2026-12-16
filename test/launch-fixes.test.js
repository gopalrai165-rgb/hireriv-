// Found in a pre-launch check: empty job pages stay out of search engines,
// /favicon.ico exists, and signing in brings people back to where they were going.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { employerNext, candidateNext } = require('../next-page');
const { hashPassword } = require('../employers');

const company = { id: 'emp-1', company: 'A Co', name: 'Ann', email: 'ann@aco.in', active: true, createdAt: '2026-01-01T00:00:00.000Z', passwordSetAt: '2026-01-01T00:00:00.000Z', passwordHash: hashPassword('Ann long password') };
let srv;
before(async () => { srv = await startServer({}, { jobs: [], employers: [company] }); });
after(() => srv && srv.stop());
const get = (p, cookie) => srv.request(p, { cookie });
const text = async (p) => (await get(p)).text();
const login = (form) => srv.request('/employer/login', { method: 'POST', form: { email: 'ann@aco.in', password: 'Ann long password', ...form } });
const BILLING = '/employer/billing#plans';

test('with no open jobs, every job landing page is noindex and out of the sitemap', async () => {
  const xml = await text('/sitemap.xml');
  for (const p of ['/jobs/office-professional', '/jobs/industry/it-software', '/jobs/states', '/salaries', '/jobs/role/accountant', '/jobs/freshers', '/jobs/in/pune']) {
    assert.match(await text(p), /<meta name="robots" content="noindex, follow">/, p);
    assert.ok(!xml.includes(`${p}</loc>`), `${p} not in the sitemap`);
  }
  for (const p of ['/', '/jobs', '/categories']) assert.doesNotMatch(await text(p), /name="robots"/, p);
  assert.doesNotMatch(await text('/'), /id="latest-jobs"/, 'no empty jobs section');
});

test('/favicon.ico is served', async () => {
  const res = await get('/favicon.ico');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /icon/);
});

test('signed out: notification settings and billing go to sign-in and remember the page', async () => {
  assert.equal((await get('/notifications/settings')).headers.get('location'), '/account/login?next=%2Fnotifications%2Fsettings');
  assert.match(await text('/account/login?next=%2Fnotifications%2Fsettings'), /href="\/employer\/login\?next=%2Fnotifications%2Fsettings"/, 'employers have their own sign-in');
  assert.doesNotMatch(await text('/account/login'), /Log in to the employer portal/);
  assert.equal((await get('/employer/billing')).headers.get('location'), '/employer/login?next=%2Femployer%2Fbilling');
  assert.match(await text('/pricing'), /href="\/employer\/login\?next=%2Femployer%2Fbilling%23plans">Choose/);
});

test('employer login returns to the page asked for, the plans section included, and never to another site', async () => {
  assert.match(await text(`/employer/login?next=${encodeURIComponent(BILLING)}`), /name="next" value="\/employer\/billing#plans"/);
  const wrong = await login({ password: 'nope', next: BILLING });
  assert.match(await wrong.text(), /name="next" value="\/employer\/billing#plans"/, 'kept after a wrong password');
  const ok = await login({ next: BILLING });
  assert.equal(ok.headers.get('location'), BILLING);
  const cookie = srv.cookieFrom(ok);
  assert.equal((await get(`/employer/login?next=${encodeURIComponent(BILLING)}`, cookie)).headers.get('location'), BILLING, 'already signed in');
  assert.match(await (await get('/pricing', cookie)).text(), /href="\/employer\/billing#plans">Choose/);
  assert.equal((await login({ next: 'https://evil.example/employer' })).headers.get('location'), '/employer');
  for (const bad of ['//evil.example/employer', '/\\evil.example', 'https://evil.example', '/admin', '/employer/../admin', '/employer/logout', '/employer/login', '/employer x']) assert.equal(employerNext(bad), '', bad);
  assert.equal(candidateNext('/account/privacy'), '/account/privacy');
  assert.equal(candidateNext('/employer'), '');
});

test('Post a Job leads to login with a way to sign up, and the two reset pages have their own titles', async () => {
  const to = (await get('/post-a-job')).headers.get('location');
  assert.equal(to, '/employer/login?next=%2Femployer%2Fjobs%2Fnew');
  assert.match(await text(to), /Log in to post your job\.[\s\S]*href="\/employer\/register"/);
  const title = (h) => h.match(/<title>([^<]*)/)[1];
  assert.match(title(await text('/employer/forgot')), /Reset your employer password/);
  assert.notEqual(title(await text('/employer/forgot')), title(await text('/account/forgot')));
});
