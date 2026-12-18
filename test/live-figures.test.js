// Step 241: live figures. The owner can show numbers counted from the site's
// own records; each appears only once it reaches 10, rounded down, and typed
// figures always win.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const lf = require('../live-figures');

const SETTINGS = { tagline: 'Hiring', phone: '+91 98765 43210', whatsapp: '919876543210', email: 'hello@hireriv.com', address: 'Pune', hours: '9-6', jobCategories: 'Technology', jobLocations: 'Pune', billing_feePercent: '8.33', billing_guaranteeDays: '90', billing_gstPercent: '18', billing_paymentDays: '15', billing_tdsPercent: '10', retentionMonths: '0' };
const placement = (i, status, company) => ({ id: `pl-${i}`, status, company, type: 'Permanent', createdAt: '2026-12-01T10:00:00.000Z' });

let srv; let admin;
before(async () => {
  const placements = [
    ...Array.from({ length: 11 }, (_, i) => placement(i, 'Joined', ['Nova Foods', 'Acme Ltd', 'Zen Retail'][i % 3])),
    placement(20, 'Contract ended', 'Acme Ltd'),
    placement(21, 'Did not join', 'Other Co'),
    placement(22, 'Awaiting joining', 'Other Co'),
  ];
  srv = await startServer({}, { placements });
  admin = await srv.adminLogin();
});
after(() => srv && srv.stop());

const page = async (p, cookie) => (await srv.request(p, { cookie })).text();
const save = async (extra) => assert.equal((await srv.request('/admin/settings', { method: 'POST', cookie: admin, form: { ...SETTINGS, ...extra } })).status, 302);

test('rounding: nothing under 10, then down to 5, 10 or 100', () => {
  assert.deepEqual([0, 9, 10, 14, 37, 99, 100, 137, 999, 1000, 3456].map(lf.roundDown), [null, null, 10, 10, 35, 95, 100, 130, 990, 1000, 3400]);
});

test('counting: real public jobs, people who joined, the companies they joined, registered job seekers', () => {
  const jobs = [{ id: 'a' }, { id: 'b', sample: true }, { id: 'c', localTestData: true }, { id: 'd', hidden: true }];
  const list = lf.measure({ jobs, placements: [placement(1, 'Joined', 'X'), placement(2, 'Left in guarantee', 'x'), placement(3, 'Did not join', 'Y')], candidates: [{}, {}], isPublicJob: (j) => !j.hidden });
  assert.deepEqual(list.map((f) => [f.key, f.count]), [['jobs', 1], ['placed', 2], ['companies', 1], ['seekers', 2]]);
  assert.ok(list.every((f) => f.value === null), 'all under 10: none shown');
});

test('off by default: the homepage has no figures strip, and Settings shows today\'s counts', async () => {
  assert.doesNotMatch(await page('/'), /<section class="stats"/);
  const settings = await page('/admin?tab=settings', admin);
  assert.match(settings, /name="live_figures" value="1">/);
  assert.match(settings, /<b>Jobs posted:<\/b> 18 <span class="muted">→ shows as 15\+<\/span>/);
  assert.match(settings, /<b>Candidates placed:<\/b> 12 <span class="muted">→ shows as 10\+<\/span>/);
  assert.match(settings, /<b>Companies hired through us:<\/b> 3 <span class="muted">→ not shown yet<\/span>/);
});

test('turned on: the homepage and About show only the figures big enough, rounded down', async () => {
  await save({ live_figures: '1' });
  for (const p of ['/', '/about']) {
    const html = await page(p);
    assert.match(html, /<span class="counter" data-target="15">15<\/span>\+<\/b><span>Jobs posted<\/span>/, p);
    assert.match(html, /data-target="10">10<\/span>\+<\/b><span>Candidates placed<\/span>/, p);
    assert.doesNotMatch(html, /Companies hired through us|Job seekers registered/, p);
  }
});

test('typed figures win over live ones; turning live off removes them again', async () => {
  await save({ live_figures: '1', stat_value_0: '250', stat_suffix_0: '+', stat_label_0: 'Hires made' });
  let home = await page('/');
  assert.match(home, /Hires made/);
  assert.doesNotMatch(home, /Jobs posted/);
  await save({});
  home = await page('/');
  assert.doesNotMatch(home, /<section class="stats"/);
  assert.doesNotMatch(await page('/admin?tab=settings', admin), /name="live_figures" value="1" checked/);
});

