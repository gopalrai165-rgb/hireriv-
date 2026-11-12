// Step 230: the team's "What needs you" by email each morning. A team member
// turns it on from the dashboard; from 8 am India time the list goes by email,
// worked out from their role, only when something is waiting. Someone made
// inactive gets nothing.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { hashPassword } = require('../employers');

const DAY = 864e5;
const iso = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString();
const day = (ahead) => new Date(Date.now() + 5.5 * 36e5 + ahead * DAY).toISOString().slice(0, 10);
const member = (id, name, role, extra = {}) => ({ id, name, email: `${id}@hireriv.test`, role, active: true, passwordHash: hashPassword(`${name} long password`), createdAt: iso(50), ...extra });
// Joined 80 days back on a 90-day guarantee: ends in 10 days.
const pl = (id, recruiterId) => ({ id, appId: `a-${id}`, candidateName: `Person ${id}`, candidateEmail: `${id}@example.in`, jobId: 't1', jobTitle: 'Job t1', employerId: '', type: 'Permanent', company: 'A Co', joiningDate: day(-80), ctc: 600000, feeMode: 'percent', feePercent: 8.33, fee: 50000, guaranteeDays: 90, status: 'Joined', invoice: null, cancelledInvoices: [], recruiterId, createdAt: iso(80), updatedAt: iso(80) });

let srv;
let rita;
let omar;
let ip = 0;
const h = () => ({ 'x-forwarded-for': `10.230.${Math.floor(++ip / 250)}.${(ip % 250) + 1}` });
const post = (url, form, cookie, headers = {}) => srv.request(url, { method: 'POST', form, cookie, headers: { ...h(), ...headers } });
const dash = async (cookie) => (await srv.request('/admin', { cookie, headers: h() })).text();

before(async () => {
  srv = await startServer({ TRUST_PROXY: '1', REMINDER_DELAY_MS: '1500', TODO_EMAIL_HOUR: '0' }, {
    team: [member('t-rita', 'Rita', 'Recruiter'), member('t-omar', 'Omar', 'Recruiter'), member('t-gone', 'Gita', 'Recruiter', { active: false })],
    placements: [pl('g1', 't-rita'), pl('g2', 't-gone')],
    'todo-emails': [{ id: 'te-rita', as: 'team', userId: 't-rita', createdAt: iso(1) }, { id: 'te-gone', as: 'team', userId: 't-gone', createdAt: iso(1) }],
  });
  rita = srv.cookieFrom(await post('/admin/login', { login: 't-rita@hireriv.test', password: 'Rita long password' }));
  omar = srv.cookieFrom(await post('/admin/login', { login: 't-omar@hireriv.test', password: 'Omar long password' }));
}, { timeout: 60000 });
after(() => srv && srv.stop());

test('a team member who turned it on gets their list by email', async () => {
  const mail = await srv.waitForEmail((m) => m.includes('waiting for you today'));
  assert.match(mail, /To: t-rita@hireriv\.test/);
  assert.match(mail, /guarantee ends within 14 days/);
  assert.match(mail, /\/admin#todo/);
  const sent = srv.records('notification-deliveries').filter((d) => d.type === 'todo-email');
  assert.equal(sent.length, 1, 'not to someone made inactive');
});

test('the team dashboard switches it on and off', async () => {
  assert.match(await dash(rita), /id="todo"[\s\S]*Stop the email/);
  assert.match(await dash(omar), /Email me each morning/);
  const r = await post('/admin/todo-email', { email: 'on' }, omar);
  assert.equal(r.status, 303);
  assert.ok(srv.records('todo-emails').some((s) => s.as === 'team' && s.userId === 't-omar'));
  await post('/admin/todo-email', { email: 'off' }, rita);
  assert.ok(!srv.records('todo-emails').some((s) => s.userId === 't-rita'));
  assert.ok(srv.records('todo-emails').some((s) => s.userId === 't-gone'), 'only their own record changes');
  assert.equal((await post('/admin/todo-email', { email: 'on' }, omar, { origin: 'https://evil.example' })).status, 403);
  assert.notEqual((await post('/admin/todo-email', { email: 'on' })).status, 303, 'signed out cannot');
});
