// Step 231: a reminder for weeks of contract work not logged. A contractor who
// didn't send a timesheet for a week that has ended gets one email (and an
// in-app note) linking to that week, at most once for each newly missed week.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, decodeEmail } = require('./helpers');

const DAY = 864e5;
const iso = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString();
// The Monday `n` weeks before this one (India time).
const monday = (n) => { const d = new Date(Date.now() + 5.5 * 36e5); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 7 * n); return d.toISOString().slice(0, 10); };
const ts = (week) => ({ id: `ts-${week}`, week, days: {}, note: '', status: 'Approved', submittedAt: iso(3) });
const contract = (id, email, extra = {}) => ({ id, appId: `a-${id}`, candidateName: `Person ${id}`, candidateEmail: email, jobId: 'j1', jobTitle: 'Packer', employerId: '', type: 'Contract', company: 'Old Co', joiningDate: monday(3), ctc: 0, feeMode: 'monthly', fee: 0, guaranteeDays: 0, status: 'Joined', invoice: null, cancelledInvoices: [], createdAt: iso(21), updatedAt: iso(21), ...extra });

let srv;
before(async () => {
  srv = await startServer({ REMINDER_DELAY_MS: '1500', TODO_EMAIL_HOUR: '0' }, {
    placements: [
      contract('c1', 'asha@example.in', { timesheets: [ts(monday(3))] }), // two weeks missing
      contract('c2', 'ben@example.in', { timesheets: [ts(monday(3)), ts(monday(2)), ts(monday(1))] }), // all logged
      contract('c3', 'cy@example.in', { status: 'Contract ended' }),
      contract('c4', 'dee@example.in', { feeMode: 'percent', type: 'Permanent' }),
    ],
  });
}, { timeout: 60000 });
after(() => srv && srv.stop());

test('a contractor with weeks not logged is reminded, with the weeks and a link', async () => {
  const mail = decodeEmail(await srv.waitForEmail((m) => m.includes('Log your work at Old Co')));
  assert.match(mail, /To: asha@example\.in/);
  assert.match(mail, /2 weeks missing/);
  assert.ok(mail.includes(`/account/timesheets/c1?week=${monday(2)}`), 'opens the oldest missing week');
  const sent = srv.records('notification-deliveries').filter((d) => d.type === 'timesheet-reminder');
  assert.equal(sent.length, 1, 'not to someone who logged every week, an ended contract or a permanent hire');
  assert.ok(srv.records('notifications').some((n) => n.type === 'timesheet-reminder' && /2 weeks not logged/.test(n.body)));
});
