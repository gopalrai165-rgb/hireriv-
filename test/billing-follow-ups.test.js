// Step 225: money that needs someone. Fees ready to invoice and invoices past
// their due date sat only behind the Placements tab's filters. The team's
// "What needs you" lists them for the people who bill, linking to the same lists.
// (A Finance Manager has no dashboard: they start on the Placements tab, which shows both.)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { hashPassword } = require('../employers');

const DAY = 864e5;
const iso = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString();
const day = (ahead) => new Date(Date.now() + 5.5 * 36e5 + ahead * DAY).toISOString().slice(0, 10);
const member = (id, name, role) => ({ id, name, email: `${id}@hireriv.test`, role, active: true, passwordHash: hashPassword(`${name} long password`), createdAt: iso(50) });
const invoice = (number, dueIn, status) => ({ number, date: day(-20), dueDate: day(dueIn), subtotal: 50000, total: 59000, status, payments: status === 'Paid' ? [{ date: day(-2), amount: 59000, tds: 0 }] : [], creditNotes: [], refunds: [] });
const pl = (id, status, inv = null) => ({ id, appId: `a-${id}`, candidateName: `Person ${id}`, candidateEmail: `${id}@example.in`, jobId: 't1', jobTitle: 'Job t1', employerId: '', type: 'Permanent', company: 'A Co', joiningDate: day(-30), ctc: 600000, feeMode: 'percent', feePercent: 8.33, fee: 50000, guaranteeDays: 90, status, invoice: inv, cancelledInvoices: [], recruiterId: '', createdAt: iso(40), updatedAt: iso(40) });

let srv;
let admin;
let fin;
let rita;
let amy;
let ip = 0;
const h = () => ({ 'x-forwarded-for': `10.225.${Math.floor(++ip / 250)}.${(ip % 250) + 1}` });
const post = (url, form, cookie) => srv.request(url, { method: 'POST', form, cookie, headers: h() });
const text = async (url, cookie = admin) => (await srv.request(url, { cookie, headers: h() })).text();
const todo = (page) => { const i = page.indexOf('id="todo"'); return i === -1 ? '' : page.slice(i, page.indexOf('</section>', i)); };

before(async () => {
  srv = await startServer({ TRUST_PROXY: '1' }, {
    team: [member('t-fin', 'Farah', 'Finance Manager'), member('t-amy', 'Amy', 'Account Manager'), member('t-rita', 'Rita', 'Recruiter')],
    placements: [
      pl('p1', 'Joined'),
      pl('p2', 'Joined'),
      pl('p3', 'Joined', invoice('INV/1', -5, 'Unpaid')),
      pl('p4', 'Joined', invoice('INV/2', -1, 'Paid')),
      pl('p5', 'Joined', invoice('INV/3', 6, 'Unpaid')),
      pl('p6', 'Awaiting joining'),
    ],
  });
  admin = await srv.adminLogin();
  fin = srv.cookieFrom(await post('/admin/login', { login: 't-fin@hireriv.test', password: 'Farah long password' }));
  amy = srv.cookieFrom(await post('/admin/login', { login: 't-amy@hireriv.test', password: 'Amy long password' }));
  rita = srv.cookieFrom(await post('/admin/login', { login: 't-rita@hireriv.test', password: 'Rita long password' }));
}, { timeout: 60000 });
after(() => srv && srv.stop());

test('an Admin sees fees to invoice and overdue invoices', async () => {
  const t = todo(await text('/admin'));
  assert.match(t, /href="\/admin\?tab=placements&amp;view=to-invoice"><span class="todo-count">2<\/span><span class="todo-text">fees are ready to invoice/, 'p1 and p2, not invoiced or not joined ones');
  assert.match(t, /href="\/admin\/placements\/p3\/payments"><span class="todo-count">1<\/span><span class="todo-text">placement has an invoice past its due date/, 'not paid or not yet due');
});

test('someone who asks for invoices but doesn’t collect sees only the fees to invoice', async () => {
  const t = todo(await text('/admin', amy));
  assert.match(t, /fees are ready to invoice/);
  assert.doesNotMatch(t, /due date/);
});

test('a recruiter, who doesn’t bill, sees neither', async () => {
  assert.doesNotMatch(todo(await text('/admin', rita)), /ready to invoice|due date/);
});

test('the links open lists with the same placements', async () => {
  const names = (page) => [...new Set([...page.matchAll(/Person (p\d)/g)].map((m) => m[1]))].sort();
  const list = (page) => page.slice(page.indexOf('class="pipeline"'));
  assert.deepEqual(names(list(await text('/admin?tab=placements&view=to-invoice', fin))), ['p1', 'p2']);
  assert.deepEqual(names(list(await text('/admin?tab=placements&view=overdue', fin))), ['p3']);
});
