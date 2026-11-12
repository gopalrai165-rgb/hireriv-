// Step 228: working with Hireriv on a company's "What needs you". Contract
// timesheets waiting for the company's approval, and invoices past their due
// date, were on the dashboard and the Invoices page but not in the list of
// what needs someone. Each shows to the people whose role covers it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { hashPassword } = require('../employers');

const DAY = 864e5;
const iso = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString();
const day = (ahead) => new Date(Date.now() + 5.5 * 36e5 + ahead * DAY).toISOString().slice(0, 10);
const person = (id, email, name) => ({ id, email, name, phone: '9800000228', passwordHash: hashPassword(`${name} long password`), emailVerifiedAt: iso(1), phoneVerifiedAt: iso(1), createdAt: iso(1), active: true, link: null });
const member = (id, userId, role) => ({ id, employerId: 'emp-a', userId, role, jobIds: [], createdAt: iso(1) });
const monday = (() => { const d = new Date(Date.now() + 5.5 * 36e5); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 7); return d.toISOString().slice(0, 10); })();
const base = (id, extra) => ({ id, appId: `a-${id}`, candidateName: `Person ${id}`, candidateEmail: `${id}@example.in`, jobId: 't1', jobTitle: 'Packer', employerId: 'emp-a', company: 'A Co', joiningDate: day(-40), ctc: 300000, guaranteeDays: 90, status: 'Joined', invoice: null, cancelledInvoices: [], createdAt: iso(40), updatedAt: iso(40), ...extra });
const invoice = (number, dueIn, status) => ({ number, date: day(-30), dueDate: day(dueIn), subtotal: 50000, total: 59000, status, payments: [], creditNotes: [], refunds: [] });

let srv;
const who = {};
let ip = 0;
const h = () => ({ 'x-forwarded-for': `10.228.${Math.floor(++ip / 250)}.${(ip % 250) + 1}` });
const post = (url, form, cookie) => srv.request(url, { method: 'POST', form, cookie, headers: h() });
const todo = async (cookie) => { const page = await (await srv.request('/employer', { cookie, headers: h() })).text(); const i = page.indexOf('id="todo"'); return i === -1 ? '' : page.slice(i, page.indexOf('</section>', i)); };

before(async () => {
  srv = await startServer({ TRUST_PROXY: '1' }, {
    employers: [{ id: 'emp-a', company: 'A Co', name: 'Ann', email: 'o@a.in', active: true, approvedAt: iso(1), createdAt: iso(60) }],
    'employer-users': [person('u-ann', 'ann@aco.in', 'Ann'), person('u-mo', 'mo@aco.in', 'Mo'), person('u-bea', 'bea@aco.in', 'Bea'), person('u-vic', 'vic@aco.in', 'Vic')],
    'employer-members': [member('m1', 'u-ann', 'owner'), member('m2', 'u-mo', 'manager'), member('m3', 'u-bea', 'billing'), member('m4', 'u-vic', 'viewer')],
    placements: [
      base('p1', { type: 'Contract', feeMode: 'monthly', fee: 0, timesheets: [{ id: 'ts1', week: monday, days: {}, note: '', status: 'Submitted', submittedAt: iso(1) }, { id: 'ts0', week: day(-35), days: {}, note: '', status: 'Approved', submittedAt: iso(30) }] }),
      base('p2', { type: 'Permanent', feeMode: 'percent', feePercent: 8.33, fee: 50000, invoice: invoice('INV/1', -4, 'Unpaid') }),
      base('p3', { type: 'Permanent', feeMode: 'percent', feePercent: 8.33, fee: 50000, invoice: invoice('INV/2', 5, 'Unpaid') }),
    ],
  });
  for (const [k, email, name] of [['ann', 'ann@aco.in', 'Ann'], ['mo', 'mo@aco.in', 'Mo'], ['bea', 'bea@aco.in', 'Bea'], ['vic', 'vic@aco.in', 'Vic']]) {
    who[k] = srv.cookieFrom(await post('/employer/login', { email, password: `${name} long password` }));
  }
}, { timeout: 60000 });
after(() => srv && srv.stop());

test('the owner sees timesheets to approve and overdue invoices', async () => {
  const t = await todo(who.ann);
  assert.match(t, /href="#timesheets"><span class="todo-count">1<\/span><span class="todo-text">timesheet is waiting for your approval/, 'not one already approved');
  assert.match(t, /href="\/employer\/invoices"><span class="todo-count">1<\/span><span class="todo-text">invoice is past the due date/, 'not one still in time');
});

test('each role sees only what it covers', async () => {
  const mo = await todo(who.mo);
  assert.match(mo, /timesheet is waiting/);
  assert.doesNotMatch(mo, /past the due date/);
  // A billing member starts on the billing page, which lists the invoices themselves.
  const r = await srv.request('/employer', { cookie: who.bea, headers: h() });
  assert.equal(r.headers.get('location'), '/employer/billing');
  assert.equal(await todo(who.vic), '', 'a viewer has nothing to do');
});
