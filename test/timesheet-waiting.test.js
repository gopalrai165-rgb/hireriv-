// Step 233: a timesheet still waiting for approval after 3 days. The email when
// it was sent went only to the company's main address; now the people who
// approve timesheets (owners and managers) get one reminder each, in-app and by
// email, or the Admins when the client isn't on the portal.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, decodeEmail } = require('./helpers');
const { hashPassword } = require('../employers');

const DAY = 864e5;
const iso = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString();
const monday = (n) => { const d = new Date(Date.now() + 5.5 * 36e5); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 7 * n); return d.toISOString().slice(0, 10); };
const person = (id, email, name) => ({ id, email, name, phone: '9800000233', passwordHash: hashPassword(`${name} long password`), emailVerifiedAt: iso(1), phoneVerifiedAt: iso(1), createdAt: iso(1), active: true, link: null });
const member = (id, userId, role) => ({ id, employerId: 'emp-a', userId, role, jobIds: [], createdAt: iso(1) });
const contract = (id, employerId, submittedAgo) => ({ id, appId: `a-${id}`, candidateName: `Person ${id}`, candidateEmail: `${id}@example.in`, jobId: 'j1', jobTitle: 'Packer', employerId, type: 'Contract', company: employerId ? 'A Co' : 'Old Co', joiningDate: monday(3), ctc: 0, feeMode: 'monthly', fee: 0, guaranteeDays: 0, status: 'Joined', invoice: null, cancelledInvoices: [], createdAt: iso(21), updatedAt: iso(21),
  timesheets: [{ id: `ts-${id}`, week: monday(1), days: { [monday(1)]: 1 }, note: '', status: 'Submitted', submittedAt: iso(submittedAgo) }] });

let srv;
before(async () => {
  srv = await startServer({ REMINDER_DELAY_MS: '1500' }, {
    employers: [{ id: 'emp-a', company: 'A Co', name: 'Ann', email: 'o@a.in', active: true, approvedAt: iso(1), createdAt: iso(60) }],
    'employer-users': [person('u-ann', 'ann@aco.in', 'Ann'), person('u-mo', 'mo@aco.in', 'Mo'), person('u-vic', 'vic@aco.in', 'Vic')],
    'employer-members': [member('m1', 'u-ann', 'owner'), member('m2', 'u-mo', 'manager'), member('m3', 'u-vic', 'viewer')],
    team: [{ id: 't-ada', name: 'Ada', email: 't-ada@hireriv.test', role: 'Admin', active: true, passwordHash: hashPassword('Ada long password'), createdAt: iso(50) }],
    placements: [contract('c1', 'emp-a', 4), contract('c2', '', 5), contract('c3', 'emp-a', 1)],
  });
}, { timeout: 60000 });
after(() => srv && srv.stop());

test('the company’s approvers are reminded about a timesheet waiting 3+ days', async () => {
  const mail = decodeEmail(await srv.waitForEmail((m) => m.includes('To: ann@aco.in') && m.includes('A timesheet is still waiting')));
  assert.match(mail, /Person c1 sent their timesheet/);
  assert.match(mail, /\/employer#timesheets/);
  await srv.waitForEmail((m) => m.includes('To: mo@aco.in') && m.includes('A timesheet is still waiting'));
  assert.ok(!srv.emails().some((m) => m.includes('To: vic@aco.in')), 'a viewer cannot approve');
  assert.ok(!srv.emails().some((m) => m.includes('Person c3')), 'not one sent yesterday');
});

test('for a client not on the portal the Admins are reminded, with Bill a month', async () => {
  const mail = decodeEmail(await srv.waitForEmail((m) => m.includes('To: t-ada@hireriv.test') && m.includes('A timesheet is still waiting')));
  assert.match(mail, /isn(&#39;|')t on the client portal/);
  assert.ok(mail.includes(`/admin/placements/c2/bill?month=${monday(1).slice(0, 7)}`));
  assert.ok(srv.records('notifications').some((n) => n.title === 'Timesheet waiting: Person c2'));
});
