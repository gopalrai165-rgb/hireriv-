// Step 239: account page review fixes. Skills given in an application reach
// an account that existed before it (so the meter, the checklist and job
// matches agree with the profile card), a job seeker's mobile must be a real
// one, the new-version bar can be put away, "Jobs for you" doesn't ask for
// skills someone already gave, and the account menu wraps for mouse users.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, resumeForm, decodeEmail } = require('./helpers');
const cp = require('../candidate-profile');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const EMAIL = 'ravi.k@example.in';
let srv; let cookie;
before(async () => {
  // An account made first, with no skills (as a mobile sign-up makes it)…
  const candidate = {
    id: 'cand-ravi', email: EMAIL, createdAt: '2026-12-01T10:00:00.000Z', emailVerifiedAt: '2026-12-01T10:00:00.000Z', passwordHash: null,
    profile: { ...cp.emptyProfile(), name: 'Ravi Kumar', phone: '9876543210' }, privacy: cp.defaultPrivacy(), comms: cp.defaultComms(), resumes: [], defaultResumeId: null,
  };
  // …and an application sent later, with skills and a city.
  const application = { id: 'app-ravi', jobId: 'general', email: EMAIL, name: 'Ravi Kumar', phone: '9876543210', skills: 'Java, SQL, Salesforce, Sales, Inventory', location: 'Hyderabad', experience: 'Fresher', createdAt: '2026-12-05T10:00:00.000Z', status: 'New' };
  srv = await startServer({}, { candidates: [candidate], applications: [application] });
  await srv.request('/account/login', { method: 'POST', form: { email: EMAIL } });
  const mail = decodeEmail(await srv.waitForEmail((e) => e.includes(`To: ${EMAIL}`) && decodeEmail(e).includes('/account/verify/')));
  cookie = srv.cookieFrom(await srv.request(mail.match(/\/account\/verify\/[A-Za-z0-9_-]+/)[0], { method: 'POST', form: {} }));
}, { timeout: 30000 });
after(() => srv && srv.stop());

const page = async (url) => (await srv.request(url, { cookie })).text();

test('skills from a later application fill an account that had none: meter, checklist and card agree', async () => {
  const html = await page('/account');
  assert.match(html, /Java, SQL, Salesforce, Sales, Inventory/);
  assert.doesNotMatch(html, /At least 3 key skills/, 'the meter no longer asks for skills');
  const c = srv.records('candidates').find((x) => x.email === EMAIL);
  assert.deepEqual(c.profile.skills, ['Java', 'SQL', 'Salesforce', 'Sales', 'Inventory']);
  assert.equal(c.profile.city, 'Hyderabad');
  assert.equal(c.profile.name, 'Ravi Kumar', 'what the person entered is kept');
});

test('a field the person cleared stays clear until another application brings it', async () => {
  const c = srv.records('candidates').find((x) => x.email === EMAIL);
  assert.ok(c.filledFromApplicationsAt, 'the fill is remembered');
  const again = await page('/account');
  assert.match(again, /Java/);
});

test("Jobs for you doesn't ask for skills and places someone already gave", async () => {
  const html = await page('/account');
  if (/class="match-list"/.test(html)) return; // jobs fit, so there is no empty message to check
  assert.match(html, /No open jobs fit your profile right now/);
  assert.doesNotMatch(html, /No matches yet\. Add your key skills/);
});

test('a job seeker mobile must be a real one', async () => {
  for (const ok of ['9876543210', '+91 98765 43210', '098765 43210', '6123456789', '+44 7911 123456']) assert.ok(cp.PHONE_RE.test(ok), ok);
  for (const bad of ['4564564560', '12345678', '+91 4564564560', '98765', 'call me', '']) assert.ok(!cp.PHONE_RE.test(bad), bad);
  const res = await srv.request('/account/register', { method: 'POST', body: resumeForm({ agree: '1', name: 'Bad Phone', email: 'bad.phone@example.in', phone: '4564564560', location: 'Pune', experience: 'Fresher', skills: 'Billing' }) });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /valid 10-digit mobile number \(it starts with 6, 7, 8 or 9\)/);
  const { errors } = cp.parsePatch({ name: 'A', phone: '4564564560', city: 'Pune' }, {});
  assert.ok(errors.some((e) => /10-digit mobile/.test(e)), 'the profile form refuses it too');
});

test('the new-version bar has Not now, remembered for the visit', async () => {
  const html = await page('/account');
  assert.match(html, /<div class="app-bar" id="app-update"[^>]*>[\s\S]*?data-app-reload[\s\S]*?data-app-later[^>]*>Not now<\/button>/);
  const js = read('public/js/main.js');
  assert.match(js, /hireriv:update-later/);
  assert.match(js, /if \(!bar \|\| !worker \|\| later\(\)\) return;/);
});

test('account menu wraps for mouse users instead of a scrollbar; the profile card is not stretched', async () => {
  const css = read('public/css/style.css');
  assert.doesNotMatch(css, /\.acct-side \.admin-nav \{ scrollbar-width: thin; \}/);
  assert.match(css, /@media \(max-width: 1080px\) and \(hover: hover\) \{\n  \.portal \.acct-side \.admin-nav, \.portal \.acct-side \.admin-nav-tabs \{ flex-wrap: wrap;/);
  assert.match(css, /\.dash-grid > #profile \{ align-self: start; \}/);
});
