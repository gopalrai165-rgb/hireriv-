// Step 234: contracts about to end. A monthly contract ending within 14 days,
// or past its end date and still Joined, told nobody. The team's "What needs
// you" now lists them (each person's own and unassigned, or all for managers),
// and /admin?tab=placements&view=contract-ending shows the same ones.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { hashPassword } = require('../employers');

const DAY = 864e5;
const iso = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString();
const day = (ahead) => new Date(Date.now() + 5.5 * 36e5 + ahead * DAY).toISOString().slice(0, 10);
const member = (id, name, role) => ({ id, name, email: `${id}@hireriv.test`, role, active: true, passwordHash: hashPassword(`${name} long password`), createdAt: iso(50) });
const pl = (id, contractEnd, extra = {}) => ({ id, appId: `a-${id}`, candidateName: `Person ${id}`, candidateEmail: `${id}@example.in`, jobId: 't1', jobTitle: 'Packer', employerId: '', type: 'Contract', company: 'A Co', joiningDate: day(-60), ctc: 0, feeMode: 'monthly', monthlyRate: 30000, fee: 0, guaranteeDays: 0, status: 'Joined', invoice: null, cancelledInvoices: [], recruiterId: '', contractEnd, createdAt: iso(60), updatedAt: iso(60), ...extra });

let srv;
let admin;
let rita;
let ip = 0;
const h = () => ({ 'x-forwarded-for': `10.234.${Math.floor(++ip / 250)}.${(ip % 250) + 1}` });
const text = async (url, cookie = admin) => (await srv.request(url, { cookie, headers: h() })).text();
const todo = (page) => { const i = page.indexOf('id="todo"'); return i === -1 ? '' : page.slice(i, page.indexOf('</section>', i)); };
const names = (page) => { const s = page.slice(page.indexOf('Showing:')); return [...new Set([...s.matchAll(/Person (k\d)/g)].map((m) => m[1]))].sort(); };

before(async () => {
  srv = await startServer({ TRUST_PROXY: '1', REMINDER_DELAY_MS: '600000' }, {
    team: [member('t-rita', 'Rita', 'Recruiter'), member('t-omar', 'Omar', 'Recruiter')],
    placements: [
      pl('k1', day(10), { recruiterId: 't-rita' }),
      pl('k2', day(14), { recruiterId: 't-omar' }),
      pl('k3', day(-3)), // ended, still Joined
      pl('k4', day(15)), // not yet
      pl('k5', null), // ongoing
      pl('k6', day(-3), { status: 'Contract ended' }),
    ],
  });
  admin = await srv.adminLogin();
  rita = srv.cookieFrom(await srv.request('/admin/login', { method: 'POST', form: { login: 't-rita@hireriv.test', password: 'Rita long password' }, headers: h() }));
}, { timeout: 60000 });
after(() => srv && srv.stop());

test('What needs you counts contracts ending within 14 days or already ended', async () => {
  assert.match(todo(await text('/admin')), /href="\/admin\?tab=placements&amp;view=contract-ending"><span class="todo-count">3<\/span><span class="todo-text">contracts end within 14 days or have ended: ask the client about extending or replacing/, 'k1, k2, k3');
  assert.match(todo(await text('/admin', rita)), /<span class="todo-count">2<\/span><span class="todo-text">contracts end within 14 days/, 'hers and the unassigned one');
});

test('the Placements filter shows the same ones, with what to do', async () => {
  const page = await text('/admin?tab=placements&view=contract-ending');
  assert.match(page, /Showing: <b>Contract ends within 14 days or has ended<\/b>\. Ask the client whether to extend/);
  assert.deepEqual(names(page), ['k1', 'k2', 'k3']);
  assert.deepEqual(names(await text('/admin?tab=placements&view=contract-ending', rita)), ['k1', 'k3']);
});
