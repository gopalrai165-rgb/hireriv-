// Step 237: homepage review fixes. FAQ structured data, one contact block,
// no repeated service lines, no filler stats, footer titles that are not
// headings, matching service photos, city names that wrap, and a WhatsApp
// button that leaves the footer's last row alone.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

let srv;
before(async () => { srv = await startServer(); });
after(() => srv && srv.stop());

const page = async (p) => (await srv.request(p)).text();
const jsonLd = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));

test('the homepage FAQ is given to Google as FAQPage data, word for word', async () => {
  const home = await page('/');
  const graph = jsonLd(home).flatMap((d) => d['@graph'] || [d]);
  const faq = graph.find((n) => n['@type'] === 'FAQPage');
  assert.ok(faq, 'FAQPage present');
  assert.equal(faq.mainEntity.length, 6);
  for (const q of faq.mainEntity) {
    assert.equal(q['@type'], 'Question');
    assert.ok(home.includes(`<summary>${q.name.replace(/'/g, '&#39;')}<svg`), q.name);
    assert.ok(q.acceptedAnswer.text.length > 20);
  }
  assert.ok(graph.some((n) => [].concat(n['@type']).includes('EmploymentAgency')), 'organisation data kept');
});

test('contact details appear once (the footer), and the services are not listed three times', async () => {
  const home = await page('/');
  assert.doesNotMatch(home, /class="contact-lines"/);
  assert.match(home, /class="contact-line"/, 'footer contact kept');
  assert.doesNotMatch(home, /Specialist recruiters for:|>Also: /);
  assert.match(home, /href="\/services" class="btn btn-primary">All staffing services/);
});

test('no stats strip without real figures; real ones from Settings are shown', async () => {
  assert.doesNotMatch(await page('/'), /<section class="stats"/);
  const admin = await srv.adminLogin();
  const settings = { tagline: 'Hiring', phone: '+91 98765 43210', whatsapp: '919876543210', email: 'hello@hireriv.com', address: 'Pune', hours: '9-6', jobCategories: 'Technology', jobLocations: 'Pune', billing_feePercent: '8.33', billing_guaranteeDays: '90', billing_gstPercent: '18', billing_paymentDays: '15', billing_tdsPercent: '10', retentionMonths: '0', stat_value_0: '120', stat_suffix_0: '+', stat_label_0: 'Hires made' };
  assert.equal((await srv.request('/admin/settings', { method: 'POST', cookie: admin, form: settings })).status, 302);
  const home = await page('/');
  assert.match(home, /<section class="stats"/);
  assert.match(home, /Hires made/);
});

test('footer column titles are plain text, not headings', async () => {
  const home = await page('/');
  assert.doesNotMatch(home, /<h2 class="footer-h">/);
  assert.equal((home.match(/<p class="footer-h">/g) || []).length, 4);
});

test('service cards show photos that match them; Electrician and Construction have different icons', async () => {
  const home = await page('/');
  for (const photo of ['svc-it-recruitment', 'svc-non-it-recruitment']) {
    assert.ok(home.includes(`/img/photos/${photo}.webp`), photo);
    assert.equal((await srv.request(`/img/photos/${photo}.webp`)).status, 200, photo);
  }
  assert.match(home, /<symbol id="i-bolt"/);
  assert.match(home, /href="\/jobs\/role\/electrician"[\s\S]{0,200}#i-bolt/);
});

test('city names wrap, the WhatsApp button keeps off the footer links, no double gap before the register banner', async () => {
  const css = await page('/css/style.css');
  assert.doesNotMatch(css, /\.page-home \.city-tile b \{[^}]*text-overflow: ellipsis/);
  assert.match(css, /\.footer-bottom \{ padding-right: 96px; \}/);
  assert.match(css, /\.page-home \.section \+ \.cta-band \{ padding-top: 0; \}/);
});
