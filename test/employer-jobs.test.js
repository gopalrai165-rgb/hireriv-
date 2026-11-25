// Employers signing up themselves (email confirmation, team approval) and
// posting their own jobs, in the portal and through the JSON API, with the
// team reviewing every job before it goes live.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, decodeEmail, resumeForm } = require('./helpers');
const { validGstin, gstinCheckChar, isFreeEmail } = require('../employers');

let srv;
let admin;
before(async () => {
  srv = await startServer({ TRUST_PROXY: '1' });
  admin = await srv.adminLogin();
});
after(() => srv && srv.stop());

let ip = 0;
const post = (url, form, opts = {}) => srv.request(url, { method: 'POST', form, ...opts, headers: { 'x-forwarded-for': `10.8.0.${++ip}`, ...(opts.headers || {}) } });
const json = (url, method, body, cookie, headers = {}) =>
  srv.request(url, { method, cookie, body: JSON.stringify(body), headers: { 'content-type': 'application/json', accept: 'application/json', 'x-forwarded-for': `10.8.1.${++ip}`, ...headers } });
const emp = (email) => srv.records('employers').find((e) => e.email === email);
const job = (id) => srv.records('jobs').find((j) => j.id === id);
// The newest matching email (a new link replaces the one before it).
async function linkIn(match, re) {
  await srv.waitForEmail(match);
  const all = srv.emails().filter(match);
  return decodeEmail(all[all.length - 1]).match(re)[0];
}
const GSTIN = '27AAPFU0939F1ZV';
const signup = { company: 'Acme Foods Pvt Ltd', industry: 'Hospitality & Food', size: '51-200', name: 'Meera Shah', email: 'meera@acmefoods.in', phone: '9822000111', gstin: GSTIN, password: 'long enough phrase', confirm: 'long enough phrase', agree: '1' };
const jobForm = {
  title: 'Packing Supervisor', category: 'Warehouse & Packing', location: 'Pune', mode: 'On-site', type: 'Full-time', experience: '2-4 years',
  salaryMin: '22000', salaryMax: '28000', salaryPeriod: 'month', shift: 'Day', hours: '9 am – 6 pm', description: 'Lead a packing team of 20.', responsibilities: 'Plan shifts\nCheck quality', skills: 'Packing, Team leadership',
};
let meera;

test('GSTIN check characters and personal mailboxes', () => {
  assert.equal(gstinCheckChar('27AAPFU0939F1Z'), 'V');
  assert.equal(validGstin(GSTIN), true);
  assert.equal(validGstin('27AAPFU0939F1ZX'), false);
  assert.equal(validGstin('27AAPFU0939F1Z'), false);
  assert.equal(isFreeEmail('a@gmail.com'), true);
  assert.equal(isFreeEmail('a@acmefoods.in'), false);
});

test('signing up checks the details', async () => {
  const res = await post('/employer/register', { ...signup, gstin: '27AAPFU0939F1ZX', password: 'short', confirm: 'short', agree: '' });
  assert.equal(res.status, 400);
  const html = await res.text();
  for (const m of ['That GSTIN doesn', 'Password must be at least 10 characters', 'Please agree to the Terms']) assert.ok(html.includes(m), m);
  assert.equal(srv.records('employers').length, 0);
});

test('an employer signs up, must confirm the email, then lands in the portal awaiting approval', async () => {
  const res = await post('/employer/register', signup);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Check your email/);
  const e = emp('meera@acmefoods.in');
  assert.equal(e.selfSignup, true);
  assert.equal(e.gstin, GSTIN);
  assert.equal(e.freeEmail, false);
  assert.equal(e.passwordHash, undefined, 'the password belongs to the person, not the company');
  const owner = srv.records('employer-users').find((u) => u.email === signup.email);
  assert.match(owner.passwordHash, /^scrypt\$/);
  assert.equal(srv.records('employer-members').find((m) => m.employerId === e.id).role, 'owner');
  assert.equal(e.approvedAt, null);

  // Logging in before confirming sends a new link instead.
  const early = await post('/employer/login', { email: signup.email, password: signup.password });
  assert.equal(early.status, 403);
  assert.match(await early.text(), /Please confirm your email first/);
  // Wait for that second link: it replaces the first.
  for (let i = 0; i < 100 && srv.emails().filter((m) => m.includes('To: meera@acmefoods.in') && m.includes('Confirm your email')).length < 2; i++) await new Promise((r) => setTimeout(r, 50));

  const verify = await linkIn((m) => m.includes('To: meera@acmefoods.in') && m.includes('Confirm your email'), /\/employer\/verify\/[a-f0-9]{64}/);
  assert.match(await (await srv.request(verify)).text(), /Confirm and continue/);
  const done = await post(verify, {});
  assert.equal(done.status, 302);
  assert.equal(done.headers.get('location'), '/employer?welcome=1');
  meera = srv.cookieFrom(done);
  assert.ok(emp('meera@acmefoods.in').emailVerifiedAt);
  await srv.waitForEmail((m) => m.includes('New employer sign-up to approve: Acme Foods'));
  const portal = await (await srv.request('/employer', { cookie: meera })).text();
  assert.match(portal, /Our team is checking your company/);
  // The confirmation link works once.
  assert.equal((await post(verify, {})).status, 410);
  const login = await post('/employer/login', { email: signup.email, password: signup.password });
  assert.equal(login.status, 302);
  assert.equal((await srv.request('/employer', { cookie: srv.cookieFrom(login) })).status, 200);
});

test('signing up again with the same email gives the same reply and a heads-up email', async () => {
  const res = await post('/employer/register', { ...signup, company: 'Someone Else' });
  assert.match(await res.text(), /Check your email/);
  assert.equal(srv.records('employers').filter((e) => e.email === signup.email).length, 1);
  await srv.waitForEmail((m) => m.includes('To: meera@acmefoods.in') && m.includes('already have a'));
});

test('a signed-in employer gets the employer header: their work links and bell, no Login, Register, Saved jobs or job-seeker links', async () => {
  const home = await (await srv.request('/', { cookie: meera })).text();
  const header = home.slice(home.indexOf('<header'), home.indexOf('</header>'));
  assert.match(header, /<a href="\/employer" class="">Dashboard<\/a><a href="\/employer\/jobs" class="">Jobs<\/a><a href="\/employer\/applicants" class="">Applicants<\/a><a href="\/employer\/interviews" class="">Interviews<\/a>/);
  assert.match(header, /href="\/notifications\?as=employer"/);
  assert.match(header, /<a href="\/employer\/jobs\/new" class="btn btn-primary btn-sm nav-cta">Post a Job<\/a>/);
  assert.doesNotMatch(header, /class="nav-login"|href="\/account\/register"|href="\/employers"|class="nav-saved|class="mobile-saved|href="\/jobs"|href="\/blog"|href="\/about"/);
  const dash = await (await srv.request('/employer', { cookie: meera })).text();
  assert.match(dash.slice(dash.indexOf('<header'), dash.indexOf('</header>')), /<a href="\/employer" class="active" aria-current="page">Dashboard<\/a>/);
  const visitor = await (await srv.request('/')).text();
  assert.match(visitor.slice(visitor.indexOf('<header'), visitor.indexOf('</header>')), /class="nav-login"[\s\S]*href="\/account\/register"/);
});

test('jobs from an employer stay hidden until the company and the job are approved', async () => {
  assert.equal((await srv.request('/post-a-job', { cookie: meera })).headers.get('location'), '/employer/jobs/new');
  // A company that signed up itself needs a verified mobile before sending jobs for review.
  const early = await post('/employer/jobs', { ...jobForm, title: 'Early Draft', action: 'publish' }, { cookie: meera });
  assert.match(decodeURIComponent(early.headers.get('location')), /verify your mobile number/);
  assert.equal(srv.records('jobs').find((x) => x.title === 'Early Draft').status, 'draft');
  await srv.verifyEmployerMobile(meera, { 'x-forwarded-for': '10.8.2.1' });
  const res = await post('/employer/jobs', { ...jobForm, minEducation: '12th', perks: ['food', 'stay'], action: 'publish' }, { cookie: meera });
  assert.equal(res.status, 302);
  const j = srv.records('jobs').find((x) => x.title === 'Packing Supervisor');
  assert.equal(j.status, 'pending');
  assert.equal(j.company, 'Acme Foods Pvt Ltd');
  assert.equal(j.employerId, emp(signup.email).id);
  assert.deepEqual(j.pay, { min: 22000, max: 28000, period: 'month', currency: 'INR' });
  assert.deepEqual([j.minEducation, j.perks], ['12th', ['food', 'stay']], 'minimum education and perks are kept');
  await srv.waitForEmail((m) => m.includes('Job to review: Packing Supervisor'));

  assert.equal((await srv.request(`/jobs/${j.id}`)).status, 404);
  assert.equal((await srv.request(`/api/jobs/${j.id}`)).status, 404);
  assert.doesNotMatch(await (await srv.request('/sitemap.xml')).text(), new RegExp(`-${j.id}<`));
  assert.match(await (await srv.request('/admin?tab=jobs', { cookie: admin })).text(), /Needs review/);

  // The company isn't approved yet, so the job can't go live.
  const tooSoon = await post(`/admin/jobs/${j.id}/approve`, {}, { cookie: admin });
  assert.match(decodeURIComponent(tooSoon.headers.get('location')), /Verify Acme Foods Pvt Ltd under Clients first/);
  assert.equal(job(j.id).status, 'pending');

  const profile = await json('/api/employers/me', 'PATCH', { website: 'https://acmefoods.in' }, meera);
  assert.equal(profile.status, 200);
  assert.equal(emp(signup.email).website, 'https://acmefoods.in');
  const request = await json('/api/companies/' + j.employerId + '/verification', 'POST', {}, meera);
  assert.equal(request.status, 202);
  assert.ok(srv.records('employer-verifications').some((check) => check.employerId === j.employerId && check.status === 'pending'));

  assert.match(await (await srv.request('/admin?tab=clients', { cookie: admin })).text(), /Awaiting approval/);
  await post(`/admin/clients/${emp(signup.email).id}/approve`, {}, { cookie: admin });
  assert.ok(emp(signup.email).approvedAt);
  await srv.waitForEmail((m) => m.includes('Acme Foods Pvt Ltd is approved'));

  await post(`/admin/jobs/${j.id}/approve`, {}, { cookie: admin });
  assert.equal(job(j.id).status, 'open');
  await srv.waitForEmail((m) => m.includes('Your job is live: Packing Supervisor'));
  const page = await srv.request(`/jobs/${j.id}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Verified employer/);
  assert.equal((await (await srv.request(`/api/jobs/${j.id}`)).json()).job.verifiedEmployer, true);
});

test('a candidate registers with a CV, applies, and sees the stage the employer updates', async () => {
  const j = srv.records('jobs').find((item) => item.title === 'Packing Supervisor');
  const email = 'packing-candidate@example.in';
  const registered = await post('/account/register', undefined, {
    body: resumeForm({ email, name: 'Packing Candidate', phone: '9845018765', location: 'Pune', agree: '1' }),
  });
  assert.equal(registered.status, 200);
  const verify = await linkIn((mail) => mail.includes('To: ' + email) && decodeEmail(mail).includes('/account/verify/'), /\/account\/verify\/[a-f0-9]{64}/);
  const candidate = srv.cookieFrom(await post(verify, {}));
  assert.match(await (await srv.request('/account', { cookie: candidate })).text(), /On file since/);
  const applied = await post('/account/apply/' + j.id, {}, { cookie: candidate });
  assert.match(decodeURIComponent(applied.headers.get('location')), /Applied for Packing Supervisor/);
  const application = srv.records('applications').find((a) => a.jobId === j.id && a.email === email);
  assert.ok(application.resume, 'the application keeps a copy of the CV');
  await srv.waitForEmail((mail) => mail.includes('To: ' + email) && decodeEmail(mail).includes("We've received your application"));

  const status = await json('/api/employers/applications/' + application.id + '/status', 'PATCH', { status: 'Screening' }, meera);
  assert.equal(status.status, 200);
  const account = await (await srv.request('/account', { cookie: candidate })).text();
  assert.match(account, /Packing Supervisor/);
  assert.match(account, /Under review/);

  const jobs = await (await srv.request('/admin?tab=jobs', { cookie: admin })).text();
  const pipeline = '/admin?tab=applications&jobId=' + j.id;
  assert.ok(jobs.includes('href="' + pipeline + '"'));
  const listing = await (await srv.request(pipeline + '&status=Screening', { cookie: admin })).text();
  assert.match(listing, /Applications for <b>Packing Supervisor<\/b>/);
  assert.match(listing, /Screening <b>1<\/b>/);
  assert.ok(listing.includes('/admin/applications/' + application.id));
  assert.doesNotMatch(listing, /General application/);
  const saved = await post('/admin/applications/' + application.id + '/status', { status: 'Screening', filter: 'Screening', jobFilter: j.id }, { cookie: admin });
  assert.equal(saved.status, 302);
  assert.equal(new URL(saved.headers.get('location'), srv.base).searchParams.get('jobId'), j.id);
  assert.equal((await srv.request(pipeline, { cookie: candidate })).status, 401);
  assert.equal((await srv.request('/admin?tab=applications&jobId=unknown', { cookie: admin })).status, 404);
});

test('jobs API for employers: create, edit, publish, with ownership and validation', async () => {
  assert.equal((await json('/api/jobs', 'POST', jobForm)).status, 401);
  const bad = await json('/api/jobs', 'POST', { ...jobForm, pay: { min: 30000, max: 20000, period: 'month' } }, meera);
  assert.equal(bad.status, 400);
  assert.deepEqual((await bad.json()).errors, ['minimum pay cannot be more than the maximum']);

  const created = await json('/api/jobs', 'POST', { ...jobForm, title: 'Forklift Operator', company: 'Fake Co', skills: ['Forklift', 'Safety'], responsibilities: ['Move pallets'] }, meera);
  assert.equal(created.status, 201);
  const body = (await created.json()).job;
  assert.equal(body.status, 'draft');
  assert.equal(body.company, 'Acme Foods Pvt Ltd', 'the company is always the account\'s own');
  assert.deepEqual(body.skills, ['Forklift', 'Safety']);

  const patched = await json(`/api/jobs/${body.id}`, 'PATCH', { title: 'Forklift Operator (Night Shift)', schedule: 'Night shift' }, meera);
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).job.title, 'Forklift Operator (Night Shift)');
  assert.equal(job(body.id).description, jobForm.description, 'fields not sent are kept');

  const published = await json(`/api/jobs/${body.id}/publish`, 'POST', {}, meera);
  assert.equal((await published.json()).job.status, 'pending');

  // The team sends it back; the employer fixes it and sends it again.
  await post(`/admin/jobs/${body.id}/reject`, { reason: 'Please add the shift timings' }, { cookie: admin });
  assert.equal(job(body.id).status, 'rejected');
  await srv.waitForEmail((m) => m.includes('Changes needed: Forklift Operator'));
  await json(`/api/jobs/${body.id}`, 'PATCH', { schedule: 'Night shift, 10 pm – 6 am' }, meera);
  assert.equal(job(body.id).status, 'draft');
  await json(`/api/jobs/${body.id}/publish`, 'POST', {}, meera);
  assert.equal(job(body.id).status, 'pending');

  // Cross-site requests are refused.
  assert.equal((await json(`/api/jobs/${body.id}`, 'PATCH', { title: 'X' }, meera, { origin: 'https://evil.example' })).status, 403);
});

test('changing a live job sends it back for review', async () => {
  const live = srv.records('jobs').find((x) => x.title === 'Packing Supervisor');
  const res = await json(`/api/jobs/${live.id}`, 'PATCH', { salaryMax: 30000 }, meera);
  assert.equal((await res.json()).job.status, 'pending');
  assert.equal((await srv.request(`/jobs/${live.id}`)).status, 404);
  await srv.waitForEmail((m) => m.includes('Changed job to review: Packing Supervisor'));
});

test('employers can only touch their own jobs', async () => {
  await post('/admin/clients', { company: 'Other Co', name: 'Ravi', email: 'ravi@other.in' }, { cookie: admin });
  const setup = await linkIn((m) => m.includes('To: ravi@other.in'), /\/employer\/setup\/[a-f0-9]{64}/);
  const ravi = srv.cookieFrom(await post(setup, { password: 'another long phrase', confirm: 'another long phrase' }));
  const theirs = srv.records('jobs').find((x) => x.title === 'Packing Supervisor');
  assert.equal((await srv.request(`/employer/jobs/${theirs.id}/edit`, { cookie: ravi })).status, 404);
  assert.equal((await post(`/employer/jobs/${theirs.id}`, jobForm, { cookie: ravi })).status, 404);
  assert.equal((await json(`/api/jobs/${theirs.id}`, 'PATCH', { title: 'Hijacked' }, ravi)).status, 404);
  assert.equal((await json(`/api/jobs/${theirs.id}/publish`, 'POST', {}, ravi)).status, 404);
  assert.equal(job(theirs.id).title, 'Packing Supervisor');
  // Clients the team added are approved already.
  assert.doesNotMatch(await (await srv.request('/employer', { cookie: ravi })).text(), /Our team is checking your company/);
});

test('the team can decline a sign-up, which closes the account', async () => {
  await post('/employer/register', { ...signup, company: 'Shady Ltd', email: 'boss@gmail.com', gstin: '' });
  assert.equal(emp('boss@gmail.com').freeEmail, true);
  const verify = await linkIn((m) => m.includes('To: boss@gmail.com'), /\/employer\/verify\/[a-f0-9]{64}/);
  const cookie = srv.cookieFrom(await post(verify, {}));
  assert.match(await (await srv.request('/admin?tab=clients', { cookie: admin })).text(), /Personal email/);
  await post(`/admin/clients/${emp('boss@gmail.com').id}/reject`, { reason: 'Could not verify' }, { cookie: admin });
  assert.equal(emp('boss@gmail.com').active, false);
  assert.equal((await srv.request('/employer', { cookie })).headers.get('location'), '/employer/login');
  const login = await post('/employer/login', { email: 'boss@gmail.com', password: signup.password });
  assert.equal(login.status, 403);
  assert.match(await login.text(), /not linked to an active company/);
  assert.equal(login.headers.get('set-cookie'), null);
});

test('Step 108: "Post similar" fills a new job form from one of the company\'s own jobs', async () => {
  const list = await (await srv.request('/employer/jobs', { cookie: meera })).text();
  const from = list.match(/href="\/employer\/jobs\/new\?from=([^"]+)"[^>]*>Post similar<\/a>/);
  assert.ok(from, 'each of the company\'s own jobs has "Post similar"');
  const mine = job(from[1]);
  assert.equal(mine.employerId, emp('meera@acmefoods.in').id);
  const count = srv.records('jobs').length;
  const html = await (await srv.request(`/employer/jobs/new?from=${mine.id}`, { cookie: meera })).text();
  assert.match(html, new RegExp(`Copied from "${mine.title}"`));
  assert.match(html, /action="\/employer\/jobs"/, 'it posts as a new job');
  assert.match(html, new RegExp(`name="title"[^>]*value="${mine.title}"`));
  assert.doesNotMatch(html, /name="closesOn"[^>]*value="\d/, 'no closing date is copied');
  // Someone else's job, the team's jobs or a made-up id give an empty form.
  const other = srv.records('jobs').find((j) => j.employerId !== mine.employerId);
  const blank = await (await srv.request(`/employer/jobs/new?from=${other ? other.id : 'hr-nope'}`, { cookie: meera })).text();
  assert.doesNotMatch(blank, /Copied from/);
  assert.equal(srv.records('jobs').length, count, 'nothing is saved until the employer saves it');
});

test('Step 109: on phones the Jobs list becomes one card per job, with every button on screen', async () => {
  const list = await (await srv.request('/employer/jobs', { cookie: meera })).text();
  assert.match(list, /<div class="dash-head dash-head-wrap">/);
  assert.match(list, /<table class="cards-on-phone">/);
  assert.match(list, /<td data-label="Status">/);
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
  assert.match(css, /\.cards-on-phone td\.row-actions \{ display: flex; flex-wrap: wrap;/);
});

test('Step 110: an employer previews their own job as job seekers will see it, before it is live', async () => {
  const list = await (await srv.request('/employer/jobs', { cookie: meera })).text();
  const id = list.match(/href="\/employer\/jobs\/([^"/]+)\/preview"/)[1];
  const mine = job(id);
  assert.notEqual(mine.status, 'open');
  const res = await srv.request(`/employer/jobs/${id}/preview`, { cookie: meera });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('x-robots-tag'), /noindex/);
  const html = await res.text();
  assert.match(html, /<b>Preview\.<\/b> This is how job seekers will see this job/);
  assert.match(html, new RegExp(`<h1[^>]*>${mine.title}</h1>`));
  assert.match(html, /Job seekers apply here once the job is live/);
  assert.doesNotMatch(html, /action="\/api\/apply"|data-viewed-job|class="share-row"|id="report"|data-sticky-apply|save-btn-lg/);
  assert.match(html, /<meta name="robots" content="noindex/);
  // Not public, and not for other companies or signed-out visitors.
  assert.equal((await srv.request(`/jobs/${id}`)).status, 404);
  const ravi = srv.cookieFrom(await post('/employer/login', { email: 'ravi@other.in', password: 'another long phrase' }));
  assert.equal((await srv.request(`/employer/jobs/${id}/preview`, { cookie: ravi })).status, 404);
  assert.notEqual((await srv.request(`/employer/jobs/${id}/preview`)).status, 200);
});

test('Step 111: everyday employer tables become cards on phones, labelled from their headings', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const view of ['employer-applicants', 'employer-interviews', 'employer-dashboard', 'employer-team', 'employer-requisitions', 'employer-contracts']) {
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'views', `${view}.ejs`), 'utf8'), /<table class="cards-on-phone">/, view);
  }
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'main.js'), 'utf8');
  assert.match(js, /document\.querySelectorAll\('table\.cards-on-phone'\)/);
  const dash = await (await srv.request('/employer', { cookie: meera })).text();
  assert.match(dash, /<td class="is-zero">·<\/td>/, 'empty stages are hidden on phones');
  // The preview no longer points to a report form it doesn't show.
  const list = await (await srv.request('/employer/jobs', { cookie: meera })).text();
  const id = list.match(/href="\/employer\/jobs\/([^"/]+)\/preview"/)[1];
  assert.doesNotMatch(await (await srv.request(`/employer/jobs/${id}/preview`, { cookie: meera })).text(), /report this job below/);
});

test('Step 114: no "0% match" for applicants who gave nothing to compare', () => {
  const { skillMatch } = require('../match');
  const job = { skills: ['Packing', 'Forklift'] };
  assert.equal(skillMatch({ name: 'A', phone: '9876543210' }, job), null);
  assert.equal(skillMatch({ skills: 'Cooking' }, job).score, 0);
  assert.equal(skillMatch({ skills: 'Packing' }, job).score, 50);
  const view = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'views', 'employer-applicant.ejs'), 'utf8');
  assert.ok(view.includes(String.raw`href="tel:<%= v.phone.replace(/[^\d+]/g, '') %>"`), 'a Call button with the digits only');
  assert.match(view, /waLink\(v\.phone\)/);
});
