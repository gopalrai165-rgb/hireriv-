// Step 226: a replacement guarantee about to end. It was only a line on the
// Placements page. The team's "What needs you" now lists guarantees ending
// within 14 days (each person's own and unassigned, or all for managers), and
// /admin?tab=placements&view=guarantee-ending shows the same ones.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { hashPassword } = require('../employers');

const DAY = 864e5;
const iso = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString();
const day = (ahead) => new Date(Date.now() + 5.5 * 36e5 + ahead * DAY).toISOString().slice(0, 10);
const member = (id, name, role) => ({ id, name, email: `${id}@hireriv.test`, role, active: true, passwordHash: hashPassword(`${name} long password`), createdAt: iso(50) });
// Joined `ago` days back on a 90-day guarantee, so it ends in 90 - ago days.
const pl = (id, ago, extra = {}) => ({ id, appId: `a-${id}`, candidateName: `Person ${id}`, candidateEmail: `${id}@example.in`, jobId: 't1', jobTitle: 'Job t1', employerId: '', type: 'Permanent', company: 'A Co', joiningDate: day(-ago), ctc: 600000, feeMode: 'percent', feePercent: 8.33, fee: 50000, guaranteeDays: 90, status: 'Joined', invoice: null, cancelledInvoices: [], recruiterId: '', createdAt: iso(ago), updatedAt: iso(ago), ...extra });

let srv;
let admin;
let rita;
let ip = 0;
const h = () => ({ 'x-forwarded-for': `10.226.${Math.floor(++ip / 250)}.${(ip % 250) + 1}` });
const post = (url, form, cookie) => srv.request(url, { method: 'POST', form, cookie, headers: h() });
const text = async (url, cookie = admin) => (await srv.request(url, { cookie, headers: h() })).text();
const todo = (page) => { const i = page.indexOf('id="todo"'); return i === -1 ? '' : page.slice(i, page.indexOf('</section>', i)); };
const names = (page) => { const s = page.slice(page.indexOf('Showing:')); return [...new Set([...s.matchAll(/Person (g\d)/g)].map((m) => m[1]))].sort(); };

before(async () => {
  srv = await startServer({ TRUST_PROXY: '1' }, {
    team: [member('t-rita', 'Rita', 'Recruiter'), member('t-omar', 'Omar', 'Recruiter')],
    placements: [
      pl('g1', 80, { recruiterId: 't-rita' }), // 10 days left
      pl('g2', 76, { recruiterId: 't-omar' }), // 14 days left
      pl('g3', 90), // ends today
      pl('g4', 75), // 15 days left: not yet
      pl('g5', 95), // ended
      pl('g6', 85, { status: 'Left in guarantee' }),
      pl('g7', 85, { feeMode: 'monthly' }),
    ],
  });
  admin = await srv.adminLogin();
  rita = srv.cookieFrom(await post('/admin/login', { login: 't-rita@hireriv.test', password: 'Rita long password' }));
}, { timeout: 60000 });
after(() => srv && srv.stop());

test('What needs you counts guarantees ending within 14 days', async () => {
  assert.match(todo(await text('/admin')), /href="\/admin\?tab=placements&amp;view=guarantee-ending"><span class="todo-count">3<\/span><span class="todo-text">guarantees end within 14 days: check the candidates are settled/, 'g1, g2, g3');
  assert.match(todo(await text('/admin', rita)), /<span class="todo-count">2<\/span><span class="todo-text">guarantees end within 14 days/, 'hers and the unassigned one');
});

test('the Placements filter shows the same ones, with what to do', async () => {
  const page = await text('/admin?tab=placements&view=guarantee-ending');
  assert.match(page, /Showing: <b>Guarantee ends within 14 days<\/b>\. Call the candidate and the client/);
  assert.deepEqual(names(page), ['g1', 'g2', 'g3']);
  assert.deepEqual(names(await text('/admin?tab=placements&view=guarantee-ending', rita)), ['g1', 'g3']);
});

test('the joining filter keeps its own wording', async () => {
  assert.match(await text('/admin?tab=placements&view=joining'), /No joining is waiting to be confirmed/);
});
