// Step 232: contract timesheets the team approves. A client not on the client
// portal can't approve its contractors' timesheets, so an Admin does from Bill
// a month, but nothing told them one was waiting. The team's "What needs you"
// now lists them for Admins, and the Placements tab has a filter for them.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { hashPassword } = require('../employers');

const DAY = 864e5;
const iso = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString();
const monday = (n) => { const d = new Date(Date.now() + 5.5 * 36e5); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 7 * n); return d.toISOString().slice(0, 10); };
const ts = (week, status = 'Submitted') => ({ id: `ts-${week}`, week, days: {}, note: '', status, submittedAt: iso(2) });
const member = (id, name, role) => ({ id, name, email: `${id}@hireriv.test`, role, active: true, passwordHash: hashPassword(`${name} long password`), createdAt: iso(50) });
const contract = (id, employerId, timesheets) => ({ id, appId: `a-${id}`, candidateName: `Person ${id}`, candidateEmail: `${id}@example.in`, jobId: 'j1', jobTitle: 'Packer', employerId, type: 'Contract', company: 'Old Co', joiningDate: monday(4), ctc: 0, feeMode: 'monthly', fee: 0, guaranteeDays: 0, status: 'Joined', invoice: null, cancelledInvoices: [], createdAt: iso(28), updatedAt: iso(28), timesheets });

let srv;
let admin;
let rita;
let ip = 0;
const h = () => ({ 'x-forwarded-for': `10.232.${Math.floor(++ip / 250)}.${(ip % 250) + 1}` });
const text = async (url, cookie = admin) => (await srv.request(url, { cookie, headers: h() })).text();
const todo = (page) => { const i = page.indexOf('id="todo"'); return i === -1 ? '' : page.slice(i, page.indexOf('</section>', i)); };
const names = (page) => { const s = page.slice(page.indexOf('Showing:')); return [...new Set([...s.matchAll(/Person (c\d)/g)].map((m) => m[1]))].sort(); };

before(async () => {
  srv = await startServer({ TRUST_PROXY: '1', REMINDER_DELAY_MS: '600000' }, {
    employers: [{ id: 'emp-p', company: 'Portal Co', name: 'Pia', email: 'p@p.in', active: true, approvedAt: iso(1), createdAt: iso(60) }],
    team: [member('t-rita', 'Rita', 'Recruiter')],
    placements: [
      contract('c1', '', [ts(monday(3), 'Approved'), ts(monday(2)), ts(monday(1))]), // no portal: two waiting
      contract('c2', 'emp-p', [ts(monday(2))]), // the client approves in its portal
      contract('c3', '', [ts(monday(2), 'Rejected')]),
    ],
  });
  admin = await srv.adminLogin();
  rita = srv.cookieFrom(await srv.request('/admin/login', { method: 'POST', form: { login: 't-rita@hireriv.test', password: 'Rita long password' }, headers: h() }));
}, { timeout: 60000 });
after(() => srv && srv.stop());

test('an Admin is told about timesheets only the team can approve', async () => {
  const t = todo(await text('/admin'));
  assert.match(t, new RegExp(`href="/admin/placements/c1/bill[?]month=${monday(2).slice(0, 7)}"><span class="todo-count">2</span><span class="todo-text">contract timesheets are waiting for your approval`));
  assert.doesNotMatch(todo(await text('/admin', rita)), /timesheet/, 'a recruiter cannot approve them');
});

test('the Placements filter lists the same ones', async () => {
  const page = await text('/admin?tab=placements&view=timesheets');
  assert.match(page, /Showing: <b>Timesheets to approve<\/b>\. These clients aren’t on the client portal/);
  assert.deepEqual(names(page), ['c1']);
});
