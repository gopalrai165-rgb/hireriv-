// Step 229: "What needs you" by email each morning. Company people who turn it
// on from the dashboard get the list by email from 8 am India time, worked out
// from their current role, and only on days when something is waiting.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { hashPassword } = require('../employers');

const DAY = 864e5;
const iso = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString();
const day = (ahead) => new Date(Date.now() + 5.5 * 36e5 + ahead * DAY).toISOString().slice(0, 10);
const person = (id, email, name) => ({ id, email, name, phone: '9800000229', passwordHash: hashPassword(`${name} long password`), emailVerifiedAt: iso(1), phoneVerifiedAt: iso(1), createdAt: iso(1), active: true, link: null });
const member = (id, userId, role) => ({ id, employerId: 'emp-a', userId, role, jobIds: [], createdAt: iso(1) });
const monday = (() => { const d = new Date(Date.now() + 5.5 * 36e5); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 7); return d.toISOString().slice(0, 10); })();
const base = (id, extra) => ({ id, appId: `a-${id}`, candidateName: `Person ${id}`, candidateEmail: `${id}@example.in`, jobId: 't1', jobTitle: 'Packer', employerId: 'emp-a', company: 'A Co', joiningDate: day(-40), ctc: 300000, guaranteeDays: 90, status: 'Joined', invoice: null, cancelledInvoices: [], createdAt: iso(40), updatedAt: iso(40), ...extra });
const sub = (id, userId) => ({ id, userId, employerId: 'emp-a', createdAt: iso(1) });

let srv;
const who = {};
let ip = 0;
const h = () => ({ 'x-forwarded-for': `10.229.${Math.floor(++ip / 250)}.${(ip % 250) + 1}` });
const post = (url, form, cookie, headers = {}) => srv.request(url, { method: 'POST', form, cookie, headers: { ...h(), ...headers } });
const dash = async (cookie) => (await srv.request('/employer', { cookie, headers: h() })).text();

before(async () => {
  srv = await startServer({ TRUST_PROXY: '1', REMINDER_DELAY_MS: '1500', TODO_EMAIL_HOUR: '0' }, {
    employers: [{ id: 'emp-a', company: 'A Co', name: 'Ann', email: 'o@a.in', active: true, approvedAt: iso(1), createdAt: iso(60) }],
    'employer-users': [person('u-ann', 'ann@aco.in', 'Ann'), person('u-mo', 'mo@aco.in', 'Mo'), person('u-vic', 'vic@aco.in', 'Vic')],
    'employer-members': [member('m1', 'u-ann', 'owner'), member('m2', 'u-mo', 'manager'), member('m4', 'u-vic', 'viewer')],
    'todo-emails': [sub('te-ann', 'u-ann'), sub('te-vic', 'u-vic')],
    placements: [
      base('p1', { type: 'Contract', feeMode: 'monthly', fee: 0, timesheets: [{ id: 'ts1', week: monday, days: {}, note: '', status: 'Submitted', submittedAt: iso(1) }] }),
      base('p2', { type: 'Permanent', feeMode: 'percent', feePercent: 8.33, fee: 50000, invoice: { number: 'INV/1', date: day(-30), dueDate: day(-4), subtotal: 50000, total: 59000, status: 'Unpaid', payments: [], creditNotes: [], refunds: [] } }),
    ],
  });
  for (const [k, email, name] of [['ann', 'ann@aco.in', 'Ann'], ['mo', 'mo@aco.in', 'Mo'], ['vic', 'vic@aco.in', 'Vic']]) {
    who[k] = srv.cookieFrom(await post('/employer/login', { email, password: `${name} long password` }));
  }
}, { timeout: 60000 });
after(() => srv && srv.stop());

test('someone who turned it on gets the list by email, once a day', async () => {
  const mail = await srv.waitForEmail((m) => m.includes('things waiting for you today'));
  assert.match(mail, /To: ann@aco\.in/);
  assert.match(mail, /A Co: 2 things waiting for you today/);
  assert.match(mail, /timesheet is waiting for your approval/);
  assert.match(mail, /invoice is past the due date/);
  const deliveries = srv.records('notification-deliveries').filter((d) => d.type === 'todo-email');
  assert.equal(deliveries.length, 1, 'only Ann: a viewer with nothing waiting gets none');
});

test('the dashboard switches it on and off', async () => {
  assert.match(await dash(who.ann), /This list comes by email each morning[\s\S]*Stop the email/);
  assert.match(await dash(who.mo), /Get this list by email each morning[\s\S]*Email me each morning/);
  const r = await post('/employer/todo-email', { email: 'on' }, who.mo);
  assert.equal(r.status, 303);
  assert.match(decodeURIComponent(r.headers.get('location')), /by email each morning/);
  assert.ok(srv.records('todo-emails').some((s) => s.userId === 'u-mo' && s.employerId === 'emp-a'));
  await post('/employer/todo-email', { email: 'off' }, who.ann);
  assert.ok(!srv.records('todo-emails').some((s) => s.userId === 'u-ann'));
  assert.equal((await post('/employer/todo-email', { email: 'on' }, who.vic, { origin: 'https://evil.example' })).status, 403, 'only from this site');
  assert.notEqual((await post('/employer/todo-email', { email: 'on' })).status, 303, 'signed out cannot');
});

test('a viewer who switched it on keeps the switch to turn it off', async () => {
  assert.match(await dash(who.vic), /id="todo"[\s\S]*Nothing right now[\s\S]*Stop the email/);
});
