// Step 227: "Things to do" at the top of a job seeker's account. Offers to
// answer, interviews to confirm, interview times to choose and unread messages
// were each on their own page or further down; now the account starts with a
// list of them, with contract timesheets to log or correct.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, decodeEmail } = require('./helpers');
const starter = require('./fixtures/jobs.json');

const DAY = 864e5;
const iso = (ahead = 0) => new Date(Date.now() + ahead * DAY).toISOString();
// One job each: two applications to the same job from one person are duplicates.
const job = (n) => ({ ...starter[0], id: `hr-227${n}`, title: `Packer a${n}`, company: 'Old Co', status: 'open', sample: false });
const app = (id, extra = {}) => ({ id, jobId: `hr-227${id.slice(1)}`, jobTitle: `Packer ${id}`, email: 'asha@example.in', name: 'Asha Rao', phone: '9811100227', createdAt: iso(-10), status: 'Interview', history: [], ...extra });
const offer = (id, extra = {}) => ({ id, createdAt: iso(-2), title: 'Packer', salary: null, joiningDate: '', respondBy: '', notes: '', approval: { status: 'approved', by: 'Olga', at: iso(-2), note: '' }, response: { status: 'awaiting', at: null, recordedBy: null, note: '' }, ...extra });
const iv = (id, ahead, confirmation) => ({ id, at: iso(ahead), duration: 30, mode: 'Phone', where: '', interviewer: 'Inez', status: 'scheduled', confirmation, feedback: [] });
const msg = (readAt) => ({ id: `m-${Math.random()}`, from: 'hiring', by: 'Olga', text: 'Hello', at: iso(-1), readAt });

const SLOT = iso(2);
// The Monday three weeks before this one (India time), when the contract started.
const CONTRACT_START = (() => { const d = new Date(Date.now() + 5.5 * 36e5); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 21); return d.toISOString().slice(0, 10); })();
let srv;
let seeker;
before(async () => {
  srv = await startServer({}, {
    jobs: [1, 2, 3, 4, 5, 6, 7, 8].map(job),
    applications: [
      app('a1', { offers: [offer('o1')] }),
      app('a2', { offers: [offer('o2', { withdrawnAt: iso(-1) })] }),
      app('a3', { interviews: [iv('i1', 2, 'awaiting'), iv('i2', 3, 'confirmed'), iv('i3', -2, 'awaiting')] }),
      app('a4', { interviewOptions: { id: 'opt', status: 'open', createdAt: iso(-1), f: { duration: 30, mode: 'Phone' }, slots: [{ at: iso(-1) }, { at: SLOT }] } }),
      app('a5', { interviewOptions: { id: 'opt2', status: 'open', createdAt: iso(-3), f: { duration: 30, mode: 'Phone' }, slots: [{ at: iso(-1) }] } }),
      app('a6', { messages: [msg(null), msg(null)] }),
      app('a7', { messages: [msg(iso(-1))] }),
      app('a8', { withdrawnAt: iso(-1), offers: [offer('o8')], messages: [msg(null)] }),
    ],
    // A monthly contract that started three weeks ago: one week sent back, the others not logged.
    placements: [{ id: 'c1', appId: 'a7', candidateName: 'Asha Rao', candidateEmail: 'asha@example.in', jobId: 'hr-2277', jobTitle: 'Packer a7', employerId: '', type: 'Contract', company: 'Old Co', joiningDate: CONTRACT_START, ctc: 0, feeMode: 'monthly', fee: 0, guaranteeDays: 0, status: 'Joined', invoice: null, cancelledInvoices: [], createdAt: iso(-21), updatedAt: iso(-21),
      timesheets: [{ id: 'ts1', week: CONTRACT_START, days: {}, note: '', status: 'Rejected', submittedAt: iso(-10), reviewedAt: iso(-9), reviewedBy: 'Olga', reviewNote: 'Check Tuesday' }] }],
  });
  const fd = new FormData();
  for (const [k, v] of Object.entries({ agree: '1', name: 'Asha Rao', email: 'asha@example.in', phone: '9811100227' })) fd.append(k, v);
  await srv.request('/account/register', { method: 'POST', body: fd });
  const seen = srv.emails().length;
  await srv.request('/account/login', { method: 'POST', form: { email: 'asha@example.in' } });
  for (let i = 0; i < 100 && !seeker; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const mail = srv.emails().slice(seen).map(decodeEmail).find((e) => e.includes('/account/verify/'));
    if (mail) seeker = srv.cookieFrom(await srv.request(mail.match(/\/account\/verify\/[A-Za-z0-9_-]+/)[0], { method: 'POST', form: {} }));
  }
}, { timeout: 60000 });
after(() => srv && srv.stop());

const todo = async () => { const page = await (await srv.request('/account', { cookie: seeker })).text(); const i = page.indexOf('id="todo"'); return i === -1 ? '' : page.slice(i, page.indexOf('</section>', i)); };

test('the account starts with what is waiting for the candidate', async () => {
  const t = await todo();
  assert.match(t, /<h2 id="todo-h">Things to do<\/h2>/);
  assert.match(t, /href="#offers"><span class="todo-count">1<\/span><span class="todo-text">job offer is waiting for your answer/, 'not a withdrawn offer or a withdrawn application');
  assert.match(t, /href="\/account\/interviews"><span class="todo-count">1<\/span><span class="todo-text">interview needs you to confirm the time/, 'not a confirmed or a past one');
  assert.match(t, /href="\/account\/interviews"><span class="todo-count">1<\/span><span class="todo-text">company offered interview times for you to choose from/, 'only offers with a time still ahead');
  assert.match(t, /href="\/account\/messages\/a6"><span class="todo-count">1<\/span><span class="todo-text">company sent you a message you haven’t read/);
  assert.match(t, /href="\/account\/timesheets\/c1"><span class="todo-count">1<\/span><span class="todo-text">timesheet was sent back to correct/);
  assert.match(t, /href="\/account\/timesheets\/c1"><span class="todo-count">2<\/span><span class="todo-text">weeks of work aren’t logged on your timesheet yet/, 'the two weeks after the one sent back; this week isn’t due yet');
});

test('answering clears each one, and the list goes when nothing is left', async () => {
  const post = (url, form = {}) => srv.request(url, { method: 'POST', cookie: seeker, form });
  await post('/account/offers/a1/o1/accept');
  await post('/account/interviews/a3/i1/confirm');
  await srv.request('/account/messages/a6', { cookie: seeker });
  await post('/account/interviews/a4/choose', { offerId: 'opt', at: SLOT });
  assert.equal(srv.records('applications').find((a) => a.id === 'a4').interviewOptions.status, 'chosen');
  assert.doesNotMatch(await todo(), /offer|interview|message/, 'only the timesheets are left');
});
