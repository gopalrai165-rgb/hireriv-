// Step 238: /jobs and /hire review fixes. No "(0)" after filter options, a
// place named once in the location lists, one "apply in one tap" promise, no
// install banner on employer pages, an employer link in a seeker's footer,
// and the hiring form keeps its per-visitor limit.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, resumeForm, decodeEmail } = require('./helpers');

let srv;
before(async () => { srv = await startServer(); });
after(() => srv && srv.stop());

const page = async (p, opts) => (await srv.request(p, opts)).text();

test('filter options show a count only when there are jobs', async () => {
  const html = await page('/jobs');
  assert.doesNotMatch(html, /\(0\)/);
  assert.match(html, /<option value="Pune" >Pune \(\d+\)<\/option>/, 'a city with jobs keeps its count');
  assert.match(html, /<option value="Goa" >Goa<\/option>/, 'a city with none has no count');
});

test('Delhi, Chandigarh and Goa are offered once, as cities, in search and job alerts', async () => {
  const html = await page('/jobs');
  for (const place of ['Delhi', 'Chandigarh', 'Goa']) {
    assert.equal((html.match(new RegExp(`<option value="${place}" [^>]*>${place}`, 'g')) || []).length, 1, `search: ${place}`);
    assert.equal((html.match(new RegExp(`<option *>${place}</option>`, 'g')) || []).length, 1, `alerts: ${place}`);
  }
  assert.match(html, /<optgroup label="Whole state">[^]*<option >Maharashtra<\/option>/, 'other states still offered');
});

test('the jobs page and the homepage make the same promise: apply in one tap', async () => {
  const jobs = await page('/jobs');
  assert.doesNotMatch(jobs, /two minutes/);
  assert.match(jobs, /Apply in one tap with a free profile/);
});

test('no "add to home screen" banner on employer pages; still on job seeker pages', async () => {
  for (const p of ['/hire', '/employers', '/services', '/pricing']) assert.doesNotMatch(await page(p), /id="app-install"/, p);
  for (const p of ['/', '/jobs']) assert.match(await page(p), /id="app-install"/, p);
});

test('a signed-in job seeker\'s footer still links employers to /employers', async () => {
  await srv.request('/account/register', { method: 'POST', body: resumeForm({ agree: '1', name: 'Foot Seeker', email: 'foot@example.in', phone: '9811100012', location: 'Pune', experience: 'Fresher', skills: 'Billing' }) });
  await srv.request('/account/login', { method: 'POST', form: { email: 'foot@example.in' } });
  const mail = decodeEmail(await srv.waitForEmail((e) => e.includes('To: foot@example.in') && decodeEmail(e).includes('/account/verify/')));
  const cookie = srv.cookieFrom(await srv.request(mail.match(/\/account\/verify\/[A-Za-z0-9_-]+/)[0], { method: 'POST', form: {} }));
  assert.match(await page('/', { cookie }), /<a href="\/employers">For employers<\/a>/);
});

test('signed out, the footer offers Post a Job and Hire a team', async () => {
  const home = await page('/');
  assert.match(home, /<a href="\/post-a-job">/);
  assert.match(home, /<a href="\/hire">/);
});

test('one visitor cannot flood the hiring form', async () => {
  const form = { from: 'hire', company: 'Flood Co', name: 'Bot', email: 'bot@flood.example', phone: '9800000009', roles: 'x' };
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await srv.request('/api/hire', { method: 'POST', headers: { accept: 'application/json' }, form })).status);
  assert.ok(codes.includes(429), `got ${codes.join(',')}`);
});
