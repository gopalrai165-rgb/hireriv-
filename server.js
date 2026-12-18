const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
// New database, outbox and upload files are private to the service account.
if (process.platform !== 'win32') process.umask(0o077);
const { createMailer } = require('./mailer');
const { open: openDb } = require('./db');
const seo = require('./seo');
const { skillMatch, buildPool, searchPool, phoneKey, candidateKey } = require('./match');
const search = require('./search');
const geo = require('./geo');
const identity = require('./identity');
const suggest = require('./suggest');
const uploadSafety = require('./uploads');
const vault = require('./vault');
const privacyModule = require('./privacy');
const securityModule = require('./security');
const subscriptions = require('./subscriptions');
// Free candidate contacts each month and contact credit packs (contact-credits.js).
const contactCredits = require('./contact-credits');
const billingRoutes = require('./billing-routes');
const paymentGateway = require('./payment-gateway');
const pgMirror = require('./pg');
const { jobSlug, jobPath, findJobBySlug, parsePost, parseSettings, SOCIAL, DEFAULT_JOB_CATEGORIES, DEFAULT_JOB_LOCATIONS, MAX_TESTIMONIALS, WORK_KINDS, WORK_KEYS, CATEGORY_WORK, workOf, workOfCategory, RESUME_OPTIONS, resumeNeeded, JOB_GROUPS, inGroup } = require('./content');
const interviews = require('./interviews');
const { totals: appTotals } = require('./app-totals');
// How fast each hiring team opens applications (response-time.js).
const responseTime = require('./response-time');
const employers = require('./employers');
const candidates = require('./candidates');
const devOutbox = require('./dev-outbox');
const jobParse = require('./job-parse');
const { SHIFTS, INDIAN_STATES } = require('./candidate-profile');
// How much English a job needs, and walk-in interview days (job-needs.js).
const jobNeeds = require('./job-needs');
const screening = require('./screening');
const rejectReasons = require('./reject-reasons');
const withdrawReasons = require('./withdraw-reasons');
const messages = require('./messages');
// What roles pay, from the pay on real listings (salaries.js).
const salaries = require('./salaries');
// Interview tips for job seekers, in general and by role (interview-tips.js).
const interviewTips = require('./interview-tips');
const employerHiring = require('./employer-hiring');
const messageTemplates = require('./message-templates');
const i18n = require('./i18n');
const employerAts = require('./employer-ats');
const placements = require('./placements');
const teamModule = require('./team');
const twofactor = require('./twofactor');
const agencyRoles = require('./agency-roles');
const applicantInvites = require('./applicant-invites');
const teamTodo = require('./team-todo');
const bulk = require('./bulk');
const reportsModule = require('./reports');
const timesheetsModule = require('./timesheets');
const history = require('./history');
const resumes = require('./resume-parse');
const jobRecommendations = require('./job-recommendations');
const employerDiscovery = require('./employer-discovery');
const agency = require('./agency');
const workforce = require('./workforce');
const clientPortal = require('./client-portal');
const crm = require('./crm');
const trust = require('./trust');
// Request and error counts and background-job runs for the operations view.
const ops = require('./ops-monitor').create();
const HEARTBEAT_MS = (Number(process.env.HEARTBEAT_MINUTES) || 5) * 60000;
// Set once trust & safety is registered; job reports become cases.
const trustHooks = { reportJob: () => null, labelsFor: () => null, hrContactFor: () => null, companyPaths: () => [] };
// Set once the CRM is registered; website inquiries and sign-ups become leads.
const leadCapture = { capture: () => null };
const { can: employerCan } = require('./employer-team');
const jobMatch = require('./job-match');
const { interviewIcs, istDay } = require('./ics');
const ogImages = require('./og');
const retentionModule = require('./retention');
const backupsModule = require('./backups');
const { paginate } = require('./paginate');
const catalog = require('./catalog');
const notifyModule = require('./notify');
const notifyEvents = require('./notify-events');
const notificationCenter = require('./notification-center');
const pushModule = require('./push');
const pwa = require('./pwa');
const analytics = require('./analytics');

const PORT = process.env.PORT || 3004;
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || '';
// Public origin used for canonical URLs, sitemap and structured data.
const whatsapp = require('./whatsapp');
const BASE_URL = (process.env.SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');

const DATA_DIR = path.join(__dirname, 'data');
const SUBMISSIONS_DIR = path.join(DATA_DIR, 'submissions');

// ---------- launch configuration (config-check.js) ----------
// In production the server refuses to start with unsafe settings, before it
// touches the database or uploads; warnings are printed and it carries on.
{
  const config = require('./config-check').check();
  if (config.production) {
    console.warn(require('./config-check').report(config));
    if (!config.ok) {
      console.error('[config] Not starting: fix the errors above (see docs/LAUNCH.md).');
      process.exit(1);
    }
  }
}
const UPLOADS_DIR = process.env.UPLOADS_DIR ? path.resolve(process.env.UPLOADS_DIR) : path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// ---------- database (SQLite) ----------
// All mutable data lives in one SQLite file. data/*.json are seed content for a
// fresh install, and old data/submissions/*.json files are imported once.
const DB_FILE = process.env.DB_FILE ? path.resolve(process.env.DB_FILE) : path.join(DATA_DIR, 'hireriv.db');
const db = openDb(DB_FILE);
// The operations counters survive restarts and deploys (ops-monitor.js).
ops.persist({ get: () => db.metaGet('ops:state'), set: (v) => db.metaSet('ops:state', v) });
// Conversion counts for the website (no personal data; see site-analytics.js).
const siteAnalytics = require('./site-analytics').create({ db });
const flushAnalytics = ops.track('analytics-flush', () => siteAnalytics.flush(), Number(process.env.ANALYTICS_FLUSH_MS) || 60 * 1000);
setInterval(() => { try { flushAnalytics(); } catch (e) { console.error('Analytics flush failed:', e.message); } }, Number(process.env.ANALYTICS_FLUSH_MS) || 60 * 1000).unref();
const FORM_TYPES = ['applications', 'hire-requests', 'contacts', 'newsletter', 'job-alerts', 'job-reports'];
for (const type of [...FORM_TYPES, 'employers']) {
  const n = db.importOnce(type, path.join(SUBMISSIONS_DIR, `${type}.json`));
  if (n) console.log(`Imported ${n} ${type} from data/submissions/${type}.json`);
}
// A new site starts with no jobs: only real vacancies are ever listed.

// One live application per person per job, enforced by the database as well as
// by saveApplication. Withdrawn applications don't count, so people can apply
// again after withdrawing.
const applicationKey = (a) => (a.withdrawnAt || a.duplicateOf ? null : `${a.jobId || 'general'}|${candidateKey(a)}`);
db.uniqueKey('applications', applicationKey);
// Before the rule existed, a person could end up with two live applications
// for one job. Once: keep the one furthest along (the earliest if level) and
// mark the others as duplicates of it, so nothing is lost and the rule can apply.
if (!db.metaGet('upgraded:application-unique-v1')) {
  const list = db.all('applications');
  const rank = { Hired: 5, Offered: 4, Interview: 3, Screening: 2, New: 1, Rejected: 0 };
  const groups = new Map();
  for (const a of list) {
    const k = applicationKey(a);
    if (k) groups.set(k, [...(groups.get(k) || []), a]);
  }
  let marked = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((x, y) => (rank[y.status] ?? 1) - (rank[x.status] ?? 1) || String(x.createdAt).localeCompare(String(y.createdAt)));
    for (const dup of group.slice(1)) { dup.duplicateOf = group[0].id; marked++; }
  }
  db.replaceAll('applications', list);
  if (marked) console.log(`Marked ${marked} duplicate application${marked === 1 ? '' : 's'} (kept the furthest along for each person and job)`);
  db.metaSet('upgraded:application-unique-v1', new Date().toISOString());
}

// Resume uploads: real PDF/Word files only, scanned when CLAMAV_HOST is set.
const resumeCheck = uploadSafety.create();
// Resume downloads go through signed links that expire after 15 minutes.
if (!db.metaGet('secret:links')) db.metaSet('secret:links', crypto.randomBytes(32).toString('hex'));
const downloadLinks = uploadSafety.links(() => db.metaGet('secret:links'));
// Uploaded documents are encrypted at rest (vault.js). The key should come
// from FILE_ENCRYPTION_KEY (kept outside the database and its backups); without
// it a key is created once and kept in the database. Keys replaced in a
// rotation go in FILE_ENCRYPTION_KEYS_OLD until the daily sweep has re-sealed every file.
{
  const old = String(process.env.FILE_ENCRYPTION_KEYS_OLD || '').split(',').map((k) => k.trim()).filter(Boolean);
  const stored = db.metaGet('secret:files');
  if (process.env.FILE_ENCRYPTION_KEY) vault.configure([process.env.FILE_ENCRYPTION_KEY, ...old, ...(stored ? [stored] : [])]);
  else {
    if (!stored) db.metaSet('secret:files', vault.newKey());
    vault.configure([db.metaGet('secret:files'), ...old]);
  }
}
// Authenticator keys (team, owner, employer people) are encrypted with the same
// key (twofactor.js seal): keys saved before Step 187 are sealed at start, and
// the daily sweep moves them to a new key after a rotation.
function sealTwoStepKeys() {
  let n = 0;
  for (const c of ['team', 'employer-users']) {
    const list = db.all(c);
    const changed = twofactor.sealRecords(list);
    if (changed) { db.replaceAll(c, list); n += changed; }
  }
  try {
    const owner = JSON.parse(db.metaGet(teamModule.OWNER_SECURITY) || 'null');
    if (owner && twofactor.sealRecords([owner])) { db.metaSet(teamModule.OWNER_SECURITY, JSON.stringify(owner)); n++; }
  } catch (e) { console.error('Sealing the owner sign-in key failed:', e.message); }
  return n;
}
try { sealTwoStepKeys(); } catch (e) { console.error('Sealing sign-in keys failed:', e.message); }
const sealUploads = ops.track('encrypt-uploads', () => { sealTwoStepKeys(); return vault.sweep(UPLOADS_DIR); }, 24 * 60 * 60 * 1000);
setTimeout(sealUploads, Number(process.env.UPLOAD_SEAL_DELAY_MS) || 5000).unref();
setInterval(sealUploads, 24 * 60 * 60 * 1000).unref();
db.importOnce('posts', path.join(DATA_DIR, 'posts.json'));
db.importOnce('site', path.join(DATA_DIR, 'site.json'));

const site = db.all('site')[0];
const saveSite = () => db.replaceAll('site', [site]);

// Older versions shipped made-up homepage figures (1,200+ vacancies filled, …)
// and sample testimonials. Only figures and quotes the team enters themselves
// are shown now: the starter figures and the samples are removed once.
if (!db.metaGet('upgraded:no-made-up-figures')) {
  const STARTER_FIGURES = '1200+Vacancies filled|3500+Professionals placed|98%Client satisfaction|45+Recruitment experts';
  if (Array.isArray(site.stats) && site.stats.map((x) => `${x.value}${x.suffix}${x.label}`).join('|') === STARTER_FIGURES) site.stats = [];
  if (!Array.isArray(site.testimonials)) site.testimonials = [];
  saveSite();
  db.metaSet('upgraded:no-made-up-figures', new Date().toISOString());
}

// One-time: the office phone, WhatsApp number and address (November 2026).
// Only placeholders are replaced, so details already changed in Settings stay.
if (!db.metaGet('upgraded:contact-details-2026-11')) {
  if (!site.phone || /0{5}/.test(site.phone)) site.phone = '+91 90308 87742';
  if (!site.whatsapp || /0{6}/.test(site.whatsapp)) site.whatsapp = '919030887742';
  if (!site.address || /your office address/i.test(site.address)) site.address = '4th Floor, 14/g, H. No. 2, Pranava Business Square, Gachibowli Miyapur Road, Opp. Sharath City Mall, Hyderabad, Dist- Rangareddy, Telangana- 500084';
  saveSite();
  db.metaSet('upgraded:contact-details-2026-11', new Date().toISOString());
}

// One-time: the office email (November 2026), only where the starter address
// was still in place.
if (!db.metaGet('upgraded:contact-email-2026-11')) {
  if (!site.email || site.email === 'hello@hireriv.com') site.email = 'hireriv26@gmail.com';
  saveSite();
  db.metaSet('upgraded:contact-email-2026-11', new Date().toISOString());
}

// One-time: sites that saved their own category list in Settings get the new
// skilled, industrial and service categories added once. Removing them again
// in Settings sticks, because this never runs twice.
if (!db.metaGet('upgraded:categories-v2')) {
  if (Array.isArray(site.jobCategories)) {
    const have = new Set(site.jobCategories.map((c) => c.toLowerCase()));
    const added = Object.keys(CATEGORY_WORK).filter((c) => !have.has(c.toLowerCase()));
    if (added.length) {
      site.jobCategories = [...site.jobCategories, ...added].slice(0, 50);
      saveSite();
    }
  }
  db.metaSet('upgraded:categories-v2', new Date().toISOString());
}
const mailer = createMailer(site);

// ---------- notifications ----------
// One service for in-app notifications and email delivery (notify.js); which
// events notify whom lives in notify-events.js. Its lookups run when an event
// happens, so the modules registered further down are ready by then.
const notify = notifyModule.create({ db });
// Phone notifications (push.js): new in-app notifications also go to the
// devices people turned them on for, in the areas they chose.
const push = pushModule.create({ db, siteUrl: process.env.SITE_URL || '' });
notify.onNotification((n) => push.deliver(n, notify.pushAllowed));
// WhatsApp (whatsapp.js): application and interview updates for job seekers who
// agreed to them. In production only once a provider is set (no outbox files of
// personal data on the server); in development they go to the outbox folder.
if (whatsapp.configured() || process.env.NODE_ENV !== 'production') {
  const toWhatsapp = whatsapp.notifier({ candidates: () => db.all('candidates'), rkOf: notify.candidateRk, siteName: site.name, baseUrl: BASE_URL });
  notify.onNotification((n) => { Promise.resolve(toWhatsapp(n)).catch(() => {}); });
}
const events = notifyEvents.create({
  notify, mailer, site, baseUrl: BASE_URL, db, readSubmissions: (t) => db.all(t), getJobs: () => jobs, formatIst: interviews.formatIst, interviewIcs, jobPath,
  appOwner: (a) => appOwner(a), team: { byId: (id) => team.byId(id), members: () => team.members() }, clients: () => clients,
  hasAccount: (email) => db.all('candidates').some((c) => c.email === String(email).toLowerCase()),
  analyticsWeekly: () => analyticsCore.weekly,
  teamTodoFor: (userId, now) => teamTodoForRecipient(userId, now),
});
// Every stage move, from any screen, goes through history.moveStage.
history.onMove((a, entry) => events.stageMoved(a, entry));

// Posts are edited from /admin. The array is mutated in place so every route
// keeps seeing the same list; savePosts() writes it back to the database.
const posts = db.all('posts').map((p) => ({ status: 'published', ...p }));
const sortPosts = () => posts.sort((a, b) => b.date.localeCompare(a.date));
sortPosts();
function savePosts() {
  sortPosts();
  db.replaceAll('posts', posts);
}
const livePosts = () => posts.filter((p) => p.status === 'published');

// One-time upgrade of the starter articles to their fuller versions. A post is
// only replaced while its text is still exactly the original seed, so anything
// edited in Admin → Blog is left alone.
if (!db.metaGet('upgraded:posts-v2')) {
  const ORIGINAL_SEED = {
    'six-stage-screening': '39bcf9d05f00887900ae02f6c44705869feab02c',
    'resume-tips-2026': '23b24525e896a2fa0a1cb2a0a55c72c4b16fcdb3',
    'contract-vs-permanent': '98a0d1008d850fae077e9dd8340770a4ca64e0fb',
  };
  const seed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'posts.json'), 'utf8'));
  const bodyHash = (body) => crypto.createHash('sha1').update(JSON.stringify(body)).digest('hex');
  let upgraded = 0;
  for (const p of posts) {
    const fresh = seed.find((s) => s.slug === p.slug);
    if (fresh && ORIGINAL_SEED[p.slug] === bodyHash(p.body)) {
      p.body = fresh.body;
      upgraded++;
    }
  }
  if (upgraded) savePosts();
  db.metaSet('upgraded:posts-v2', new Date().toISOString());
}

// ---------- jobs (editable from /admin) ----------
let jobs = db.all('jobs').map((j) => ({ status: 'open', ...j }));

// Older versions started with example jobs labelled "Sample listing". They were
// never real vacancies, so they are removed once (an example the team edited
// became a real job then and is kept).
if (!db.metaGet('upgraded:remove-sample-jobs')) {
  const before = jobs.length;
  jobs = jobs.filter((j) => j.sample !== true);
  if (jobs.length !== before) db.replaceAll('jobs', jobs);
  db.metaSet('upgraded:remove-sample-jobs', new Date().toISOString());
}
const isSample = (j) => j.sample === true;

// Pay is kept as numbers ({ min, max, period, currency }) so jobs can be
// filtered and sorted by pay. Older jobs only had salary text: read the numbers
// out of it once. The text stays as shown; editing the job rebuilds it.
if (!db.metaGet('upgraded:pay-v1')) {
  let n = 0;
  for (const j of jobs) {
    if (j.pay !== undefined) continue;
    j.pay = search.payFromText(j.salary);
    const extra = String(j.salary || '').match(/\+\s*(.+)$/);
    j.payNote = j.pay ? (extra ? `+ ${extra[1].trim()}` : '') : String(j.salary || '');
    n++;
  }
  if (n) db.replaceAll('jobs', jobs);
  db.metaSet('upgraded:pay-v1', new Date().toISOString());
}
// What job cards and pages show: the pay from its numbers, plus any note.
const salaryText = (pay, note) => [search.payText(pay), note].filter(Boolean).join(' ');
// Jobs that were live before job alerts existed count as already announced.
for (const j of jobs) if (j.status === 'open' && !j.alertsSentAt) j.alertsSentAt = j.posted;
const sortJobs = () => jobs.sort((a, b) => b.posted.localeCompare(a.posted));
sortJobs();

let jobsVersion = 0;
function saveJobs() {
  sortJobs();
  db.replaceAll('jobs', jobs);
  jobsVersion++;
}
// Numbers worked out from the live jobs (homepage counts), kept until the jobs
// are saved again or a minute passes (closing dates and edits made elsewhere).
const jobStatsCache = new Map();
function fromJobs(name, fn) {
  const hit = jobStatsCache.get(name);
  const day = todayIst();
  if (hit && hit.version === jobsVersion && hit.day === day && hit.at > Date.now() - 60000) return hit.value;
  const value = fn();
  jobStatsCache.set(name, { version: jobsVersion, day, at: Date.now(), value });
  return value;
}
// A job by id without searching the list (the admin pages ask once per
// application). Rebuilt when the list is saved, grows or shrinks; the job
// objects themselves are the live ones.
let jobIndex = { list: null, version: -1, length: -1, map: new Map() };
function jobWithId(id) {
  if (jobIndex.list !== jobs || jobIndex.version !== jobsVersion || jobIndex.length !== jobs.length) {
    jobIndex = { list: jobs, version: jobsVersion, length: jobs.length, map: new Map(jobs.map((j) => [j.id, j])) };
  }
  return jobIndex.map.get(id);
}

// Open, and not past its closing date (the hourly check closes it for good).
const isOpen = (j) => j.status === 'open' && !(j.closesOn && j.closesOn < todayIst());
const verifiedVacancy = (j) => j.employerId ? verifiedEmployer(j) : j.verifiedByHireriv === true;
const isPublicJob = (j) => !isSample(j) && !j.moderation?.locked && verifiedVacancy(j) && ['open', 'closed'].includes(j.status);
const isLive = (j) => isOpen(j) && isPublicJob(j);
db.onChange((collection) => { if (collection === 'employers') jobsVersion++; });
const openJobs = () => jobs.filter(isLive);
const todayIst = () => istDay();
// Open jobs with no closing date are flagged in admin after this many days.
const STALE_JOB_DAYS = 60;
const jobAgeDays = (j) => Math.floor((Date.parse(todayIst()) - Date.parse(j.posted)) / 86400000);
const isStaleJob = (j) => j.status === 'open' && !j.closesOn && jobAgeDays(j) >= STALE_JOB_DAYS;

// A job's closing date is the last day to apply (India time). After it, the job
// closes by itself: it leaves the listings and the sitemap and stops taking applications.
function closeExpiredJobs() {
  const today = todayIst();
  const expired = jobs.filter((j) => j.status === 'open' && j.closesOn && j.closesOn < today);
  for (const j of expired) Object.assign(j, { status: 'closed', closedAt: new Date().toISOString(), closedReason: 'Closing date passed' });
  if (expired.length) saveJobs();
  for (const j of expired) events.jobExpired(j);
  return expired.length;
}
setImmediate(closeExpiredJobs);
setInterval(ops.track('close-expired-jobs', closeExpiredJobs, 60 * 60 * 1000), 60 * 60 * 1000).unref();
// How many jobs have each value of a field (a loop: spreading an object per job was quadratic).
function countBy(list, field) {
  const out = {};
  for (const j of list) out[j[field]] = (out[j[field]] || 0) + 1;
  return out;
}
const categoriesOf = (list) => [...new Set(list.map((j) => j.category))];
// The category list from Settings, plus any older category a job still uses.
const jobCategories = () => [...new Set([...(site.jobCategories || DEFAULT_JOB_CATEGORIES), ...categoriesOf(jobs)])];
// Categories split by kind of work, for grouped dropdowns.
const groupCategories = (list) => WORK_KINDS.map((c) => ({ ...c, categories: list.filter((cat) => workOfCategory(cat) === c.key) })).filter((g) => g.categories.length);
const locationsOf = (list) => [...new Set(list.map((j) => j.location))].sort();
// The location list from Settings plus any a job still uses, A–Z with Remote first.
const jobLocations = () =>
  [...new Set([...(site.jobLocations || DEFAULT_JOB_LOCATIONS), ...locationsOf(jobs)])]
    .sort((a, b) => (a === 'Remote' ? -1 : b === 'Remote' ? 1 : a.localeCompare(b)));
// Remote jobs match every city in job alerts and are marked TELECOMMUTE for Google.
const modes = ['On-site', 'Hybrid', 'Remote', 'Field work', 'Client site'];
const JOB_TYPES = ['Full-time', 'Part-time', 'Contract', 'Temporary', 'Daily wage / Gig', 'Apprenticeship', 'Internship'];

// Application pipeline stages a recruiter moves a candidate through.
// Hiring stages (ats.js): the pipeline, then On hold and Rejected. Withdrawn is kept apart (withdrawnAt).
const APP_STATUSES = require('./ats').STAGES;

// ---------- submissions (one collection per form type, newest first) ----------
const readSubmissions = (type) => db.all(type);
const writeSubmissions = (type, list) => db.replaceAll(type, list);
// Consent records, data requests and the retention policy (privacy.js). The
// erasure journal sits next to the database file, outside it and its backups.
const privacy = privacyModule.create({ db, notify, readSubmissions, writeSubmissions, saveSubmission, journalFile: path.join(path.dirname(DB_FILE), 'erasures.log') });

// ---------- PostgreSQL copy of the jobs data (only with DATABASE_URL) ----------
// Jobs, their places, categories and skills, applications and saved jobs are
// copied to Postgres moments after each save, and /api/jobs searches there.
// Candidates appear only as a keyed hash, never by name, email or phone.
if (!db.metaGet('secret:pg-hash')) db.metaSet('secret:pg-hash', crypto.randomBytes(32).toString('hex'));
const PG_HASH_SECRET = db.metaGet('secret:pg-hash');
const pg = process.env.DATABASE_URL
  ? pgMirror.create({
    url: process.env.DATABASE_URL,
    schema: process.env.PG_SCHEMA || '',
    source: () => ({ jobs, applications: readSubmissions('applications'), savedJobs: readSubmissions('saved-jobs'), categories: jobCategories() }),
    describe: {
      workOf, workOfCategory, slugOf: jobSlug, stateOf: search.stateOf, monthlyMax: search.monthlyMax, experienceRange: search.experienceRange,
      quickApply: (j) => !resumeNeeded(j), groupKeys: (j) => JOB_GROUPS.filter((g) => inGroup(g, j)).map((g) => g.key),
    },
    candidateHash: (r) => crypto.createHmac('sha256', PG_HASH_SECRET).update(candidateKey(r)).digest('hex'),
    levels: search.EXPERIENCE_LEVELS,
    words: search.words,
    log: (m) => console.log(m),
  })
  : null;
if (pg) {
  db.onChange((collection) => { if (['jobs', 'applications', 'saved-jobs', 'site'].includes(collection)) pg.changed(); });
  pg.start().catch((err) => console.error(`Postgres unavailable (the site keeps working from SQLite): ${err.message}`));
}

function saveSubmission(type, record) {
  const entry = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...record };
  db.prepend(type, entry);
  return entry;
}

// ---------- validation helpers ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^[+\d][\d\s-]{7,16}$/;

function clean(body, fields) {
  const out = {};
  for (const f of fields) out[f] = String(body[f] ?? '').trim().slice(0, 2000);
  return out;
}

function validate(data, required) {
  const errors = [];
  for (const f of required) if (!data[f]) errors.push(`${f} is required`);
  if (data.email && !EMAIL_RE.test(data.email)) errors.push('email is invalid');
  if (data.phone && !PHONE_RE.test(data.phone)) errors.push('phone is invalid');
  return errors;
}

// Forms are enhanced with fetch (JSON response) but still work as plain HTML posts.
// Messages are shown in the page's language where a translation exists
// (i18n.js); `fields` names the form fields that need fixing.
const FIELD_ERROR = /^(\w+) is (?:required|invalid)$/;
function respond(req, res, errors, message) {
  const wantsJson = (req.get('Accept') || '').includes('application/json');
  const tm = req.t ? req.t.tm : (x) => x;
  if (errors.length) {
    const fields = errors.map((e) => (e.match(FIELD_ERROR) || [])[1]).filter(Boolean);
    if (wantsJson) return res.status(400).json({ ok: false, errors: errors.map(tm), fields });
    return res.status(400).render('thanks', { title: 'Please check your details', page: '', ok: false, message: errors.map(tm).join(', '), noindex: true });
  }
  message = tm(message);
  if (wantsJson) return res.json({ ok: true, message });
  return res.render('thanks', { title: 'Thank you', page: '', ok: true, message, noindex: true });
}

// ---------- spam protection ----------
// Hidden "website" field: people never see it, form-filling bots do. Bots get a
// normal success reply so they have no signal to adapt to, but nothing is kept.
const isBot = (body) => Boolean(body && String(body.website || '').trim());

// Small in-memory sliding-window limiter, keyed by bucket + client IP.
const hits = new Map();
function overLimit(key, max, windowMs) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  return recent.length > max;
}
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [key, times] of hits) if (times[times.length - 1] < cutoff) hits.delete(key);
}, 10 * 60 * 1000).unref();

function limit(bucket, max, windowMs = 10 * 60 * 1000) {
  return (req, res, next) => {
    if (!overLimit(`${bucket}:${req.ip}`, max, windowMs)) return next();
    const message = 'Too many submissions from your connection. Please wait a few minutes and try again.';
    if ((req.get('Accept') || '').includes('application/json')) return res.status(429).json({ ok: false, errors: [message] });
    res.status(429).render('thanks', { title: 'Please slow down', page: '', ok: false, message, noindex: true });
  };
}

// ---------- uploads ----------
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS_DIR,
    filename: (req, file, cb) =>
      cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = ['.pdf', '.doc', '.docx'].includes(path.extname(file.originalname).toLowerCase());
    cb(ok ? null : new Error('Resume must be a PDF, DOC or DOCX file'), ok);
  },
});

// ---------- app ----------
const app = express();
// Security log and alerts (security.js): failed sign-ins, refused requests,
// document downloads and exports, privileged changes.
const security = securityModule.create({ db, notify, mailer, getTeam: () => team });
app.use(security.observe);
// Unread notification counts for the header bells (notification-center.js).
app.use((req, res, next) => center.locals(req, res, next));
// Lets the header show "My account" and the page script keep saved jobs in the account.
app.use((req, res, next) => {
  res.locals.candidateSignedIn = /(?:^|;\s*)hr_cand=/.test(req.headers.cookie || '') && Boolean(candidateAccounts.currentEmail(req));
  // And the employer's header (Dashboard and their bell in place of Login).
  res.locals.employerSignedIn = /(?:^|;\s*)hr_emp=/.test(req.headers.cookie || '') && Boolean(clients.currentEmployer(req));
  // And the team's (admin links in place of the visitor menu).
  const teamUser = /(?:^|;\s*)hr_admin=/.test(req.headers.cookie || '') ? team.currentUser(req) : null;
  res.locals.teamSignedIn = Boolean(teamUser);
  res.locals.navRole = navRoleOf(req.path, res.locals);
  res.locals.navMenu = res.locals.navRole === 'team' ? teamMenu(req, teamUser) : res.locals.navRole === 'employer' ? employerMenu(req) : null;
  // The team console's sidebar (partials/team-side) on /admin and the team's tool pages.
  if (teamUser) res.locals.teamSide = teamSideOf(req, teamUser);
  next();
});
// Whose menu the header and the phone bar show: the team on /admin pages,
// an employer on theirs, then an employer, the team, a job seeker, a visitor.
function navRoleOf(p, { teamSignedIn, employerSignedIn, candidateSignedIn }) {
  if (teamSignedIn && /^\/admin(\/|$)/.test(p)) return 'team';
  if (employerSignedIn && /^\/employer(\/|$)/.test(p)) return 'employer';
  if (employerSignedIn) return 'employer';
  if (teamSignedIn && !candidateSignedIn) return 'team';
  return candidateSignedIn ? 'seeker' : 'visitor';
}
// The work links in the header and phone bar: only the sections this person
// may open (the same rules as the admin tabs and the employer portal tabs).
// The team console's sidebar: the admin sections the person may open, in
// groups, and the tools their role includes, the open one marked by address.
function teamSideOf(req, user) {
  const tabs = tabsFor(user);
  const can = (a) => agencyRoles.can(user, a);
  const tools = [
    can('requisitions.view') ? ['/admin/workspace', 'Agency & staffing'] : can('invoices.draft') ? ['/admin/invoice-drafts', 'Invoice drafts'] : null,
    can('crm.view') ? ['/admin/crm', 'Sales CRM'] : null,
    user.role === 'Admin' ? ['/admin/notifications', 'Email delivery'] : null,
    user.role === 'Admin' ? ['/admin/export-requests', 'Export approvals'] : null,
    user.role === 'Admin' ? ['/admin/campaigns', 'Email campaigns'] : null,
    user.role === 'Admin' ? ['/admin/government-jobs', 'Government jobs'] : null,
    can('analytics.view') ? ['/admin/analytics', 'Analytics'] : null,
    can('site.analytics') ? ['/admin/site-analytics', 'Website analytics'] : null,
    can('subscriptions.view') ? ['/admin/billing', 'Plans & payments'] : null,
    can('security.view') ? ['/admin/security-events', 'Security & privacy'] : can('privacy.requests') ? ['/admin/data-requests', 'Data requests'] : null,
    can('trust.overview') ? ['/admin/overview', 'Trust & safety'] : null,
    ['/notifications?as=team', 'Notifications'],
    ['/admin/security', 'Sign-in security'],
  ].filter(Boolean).map(([href, label]) => {
    const base = href.split('?')[0];
    return { href, label, current: req.path === base || req.path.startsWith(`${base}/`) };
  });
  return {
    user, roleLabel: (agencyRoles.ROLE_INFO[user.role] || { label: user.role }).label, labels: TAB_LABELS, tools,
    groups: TAB_GROUPS.map(([label, list]) => [label, list.filter((t) => tabs.includes(t))]).filter(([, list]) => list.length),
  };
}
// Each link: [key, href, label key, short label key, icon].
function teamMenu(req, user) {
  const tabs = tabsFor(user);
  const now = req.path === '/admin' ? String(req.query.tab || 'dashboard') : req.path.startsWith('/admin/jobs') ? 'jobs' : '';
  const links = [
    ['dashboard', '/admin', 'employerDashboard', 'employerDashboard', 'chart'],
    ['applications', '/admin?tab=applications', 'applications', 'applications', 'users'],
    ['jobs', '/admin?tab=jobs', 'jobs', 'jobs', 'briefcase'],
    ['hire-requests', '/admin?tab=hire-requests', 'hireRequests', 'requestsShort', 'mail'],
  ].filter(([k]) => tabs.includes(k)).map(([key, href, label, short, icon]) => ({ key, href, label, short, icon, current: now === key }));
  return { as: 'team', links, post: tabs.includes('jobs') ? '/admin/jobs/new' : null, posting: req.path === '/admin/jobs/new' };
}
function employerMenu(req) {
  const c = clients.context(req);
  if (!c) return null;
  const m = c.member;
  const all = [
    ['dashboard', '/employer', 'employerDashboard', 'employerDashboard', 'chart'],
    ['jobs', '/employer/jobs', 'jobs', 'jobs', 'briefcase'],
    ['applicants', '/employer/applicants', 'applicants', 'applicants', 'users'],
    ['interviews', '/employer/interviews', 'interviews', 'interviews', 'clock'],
    ['billing', '/employer/billing', 'billing', 'billingShort', 'wallet'],
    ['workforce', '/employer/workforce', 'workforce', 'workforce', 'users'],
    ['invoices', '/employer/invoices', 'invoices', 'invoices', 'finance'],
    ['settings', '/employer/settings', 'settings', 'settings', 'gear'],
  ];
  // Site supervisors only work with their workers; billing administrators only on billing.
  const keys = m.role === 'supervisor' ? ['workforce', 'settings']
    : m.role === 'billing' ? ['billing', 'invoices', 'settings']
      : ['dashboard', 'jobs', 'applicants', 'interviews', ...(employerCan(m, 'billing.view') ? ['billing'] : [])];
  const p = req.path;
  const under = (href) => p === href || p.startsWith(`${href}/`);
  const links = all.filter(([k]) => keys.includes(k)).map(([key, href, label, short, icon]) => ({
    key, href, label, short, icon,
    current: key === 'dashboard' ? p === '/employer' : key === 'applicants' ? under(href) || under('/employer/ats') : key === 'jobs' ? under(href) && p !== '/employer/jobs/new' : under(href),
  }));
  return { as: 'employer', links, post: keys.includes('jobs') && employerCan(m, 'jobs.create') ? '/employer/jobs/new' : null, posting: p === '/employer/jobs/new' };
}
// Behind a reverse proxy (Nginx, Render, etc.) set TRUST_PROXY=1 so req.ip is the visitor, not the proxy.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// Compiled templates are cached in production (Express's default); VIEW_CACHE=1
// does the same elsewhere, so the load test measures what the live site does.
if (process.env.VIEW_CACHE === '1') app.set('view cache', true);
app.disable('x-powered-by');
// Pages, API answers and other text sent compressed: zstd, Brotli or gzip,
// whichever the browser takes (compress.js). COMPRESSION=off turns it off
// when a proxy in front already compresses.
const compress = require('./compress');
app.use(compress.pages({ disabled: /^(off|0|false|no)$/i.test(process.env.COMPRESSION || '') }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
// Webhook signatures (email and payments) cover the exact bytes sent, so keep them.
app.use(express.json({ limit: '100kb', verify: (req, res, buf) => { if (req.url.startsWith('/webhooks/') || req.url.startsWith('/api/webhooks/')) req.rawBody = Buffer.from(buf); } }));
// Express 5 leaves req.body undefined when nothing was parsed; the routes expect an object.
app.use((req, res, next) => { if (req.body === undefined) req.body = {}; next(); });
// Security headers. The CSP only allows our own scripts (no inline JS), Google
// Fonts for type, and never lets another site frame these pages.
// Google Analytics (GA_MEASUREMENT_ID) adds Google's tag and collection hosts;
// public/js/analytics.js loads it only after the visitor allows it.
const GA_ID = /^G-[A-Z0-9]{4,12}$/.test(process.env.GA_MEASUREMENT_ID || '') ? process.env.GA_MEASUREMENT_ID : '';
const GA_HOSTS = GA_ID ? ' https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com' : '';
const CSP = [
  "default-src 'self'",
  `script-src 'self'${GA_ID ? ' https://www.googletagmanager.com' : ''}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  `img-src 'self' data:${GA_HOSTS}`,
  `connect-src 'self'${GA_HOSTS}`,
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
].join('; ');
const HTTPS = /^https:/.test(BASE_URL);
const VOICE_INPUT = !/^(off|0|false|no)$/i.test(process.env.VOICE_INPUT || '');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    // Speaking instead of typing (VOICE_INPUT, on by default) needs the
    // microphone on this site's own pages; never in frames or other sites.
    // Geolocation only for "Use my location" on Find Jobs, after a tap.
    'Permissions-Policy': `camera=(), microphone=${VOICE_INPUT ? '(self)' : '()'}, geolocation=(self), payment=()`,
    // Public job pages start loading as a link is pressed (speculation-rules.json).
    'Speculation-Rules': '"/speculation-rules.json"',
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
  if (HTTPS) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
// 103 Early Hints: a browser opening a page starts fetching the stylesheet
// while the page is still being put together. EARLY_HINTS=off turns it off.
const EARLY_HINTS = !/^(off|0|false|no)$/i.test(process.env.EARLY_HINTS || '');
app.use((req, res, next) => {
  if (EARLY_HINTS && req.method === 'GET' && typeof res.writeEarlyHints === 'function' && /text\/html/.test(req.get('Accept') || '') && !/^\/(api|css|js|img|og|uploads)\//.test(req.path)) {
    try { res.writeEarlyHints({ link: `</css/style.css?v=${app.locals.assetVersion}>; rel=preload; as=style` }); } catch { /* the connection may not allow it */ }
  }
  next();
});

// Speculation rules for browsers that support them: fetch a public job page
// or job list the moment a link to it is pressed ("conservative"), so it
// opens faster. Only public pages; nothing signed-in, no forms, no files. A
// prefetch becomes the real visit, so page counts stay right.
const SPECULATION_RULES = JSON.stringify({
  prefetch: [{
    source: 'document',
    where: { and: [{ href_matches: ['/', '/jobs', '/jobs/*', '/categories', '/companies/*'] }, { not: { selector_matches: '[download], [rel~="nofollow"], [target="_blank"]' } }] },
    eagerness: 'conservative',
  }],
});
app.get('/speculation-rules.json', (req, res) => res.type('application/speculationrules+json').set('Cache-Control', 'public, max-age=3600').send(SPECULATION_RULES));

// Health check for hosts and uptime monitors: confirms the database answers.
app.use(ops.middleware);
app.get('/healthz', (req, res) => {
  try {
    db.count('jobs');
    res.set('Cache-Control', 'no-store').json({ ok: true, uptime: Math.round(process.uptime()) });
  } catch (err) {
    res.status(503).json({ ok: false });
  }
});

// Staging mode (staging.js, SITE_ENV=staging): no indexing, a banner, an
// optional password in front of every page and messages only to the team.
const staging = require('./staging').create({ limit });
app.use(staging.middleware);
staging.routes(app);

// Light pages for slow connections: browsers asking to save data (Save-Data)
// skip the web font and use the system font instead.
app.use((req, res, next) => {
  res.locals.saveData = /^on$/i.test(String(req.get('Save-Data') || ''));
  if (req.method === 'GET') res.vary('Save-Data');
  next();
});
// The CSS and JS, compressed once at the best level (compress.js).
if (!/^(off|0|false|no)$/i.test(process.env.COMPRESSION || '')) app.use(compress.assets(path.join(__dirname, 'public'), undefined, { live: process.env.NODE_ENV !== 'production' }));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  // App icons change rarely; a new version gets a new file name. Files asked
  // for with their fingerprint (?v=) never change, so browsers keep them a year.
  setHeaders: (res, file) => {
    if (file.includes(`${path.sep}icons${path.sep}`)) res.set('Cache-Control', 'public, max-age=604800');
    if (res.req && res.req.query && res.req.query.v) res.set('Cache-Control', compress.YEAR);
  },
}));

// The interface language (i18n.js): ?lang=, the hr_lang cookie from the
// language selector, or the language saved on a candidate's account.
const i18nDesk = i18n.create({
  secure: HTTPS, sameOrigin, limit,
  preferenceOf: (req) => {
    if (!/(?:^|;\s*)hr_cand=/.test(req.headers.cookie || '')) return '';
    const email = candidateAccounts.currentEmail(req);
    const c = email && candidateAccounts.helpers.candidateOf(email);
    return (c && c.language) || '';
  },
  savePreference: (req, code) => {
    const email = candidateAccounts.currentEmail(req);
    const c = email && candidateAccounts.helpers.candidateOf(email);
    if (c && c.language !== code) { c.language = code; candidateAccounts.helpers.saveCandidate(c); }
  },
  track: (event, label, req) => siteAnalytics.track(event, label, req),
});
app.use(i18nDesk.middleware);
// Dates, "closes in" and job titles in the page's language.
app.use((req, res, next) => {
  const t = req.t;
  res.locals.closingSoon = (job) => {
    const left = daysLeft(job);
    return left === null ? '' : left === 0 ? t.t('time.lastDay') : left === 1 ? t.t('time.tomorrow') : t.t('time.closesIn', { count: left });
  };
  res.locals.voiceInput = VOICE_INPUT;
  // Which languages each job is translated into (the jobs lists link to them).
  res.locals.translationStatus = (job) => (jobTranslations && job && job.id ? jobTranslations.statusFor(job) : []);
  // The approved translation of a job's title in this language (job cards).
  res.locals.jobTitleIn = (job) => {
    const x = jobTranslations && jobTranslations.publicFor(job, req.locale);
    return x ? { text: x.title, lang: req.locale } : { text: job.title, lang: '' };
  };
  next();
});
i18nDesk.register(app);
let jobTranslations = null;

app.locals.site = site;
app.locals.catalog = catalog;
app.locals.workOf = workOf;
app.locals.isSample = (j) => j.sample === true;
app.locals.resumeNeeded = resumeNeeded;
// Walk-in days and the English a job needs, for cards and the job page.
app.locals.walkInOf = (j) => jobNeeds.walkInOf(j, todayIst());
app.locals.walkInDays = (w) => jobNeeds.walkInDays(w, todayIst());
app.locals.perksOf = jobNeeds.perksOf;
app.locals.itemsOf = jobNeeds.itemsOf;
app.locals.startsNow = jobNeeds.startsNow;
// How many people applied to a live, real job (null for sample and closed
// jobs), from the shared running totals (app-totals.js).
// "Usually opens applications within a day / 3 days": 'day', '3days' or '' (response-time.js).
app.locals.responseLabel = (job) => (job && job.status === 'open' && job.sample !== true ? responseTime.labelFor(job, db.snapshot('applications'), jobWithId) : '');
app.locals.appliedCount = (job) => (job && job.status === 'open' && job.sample !== true ? appTotals(db.snapshot('applications')).perJob[job.id] || 0 : null);
app.locals.areaLabel = geo.areaLabel;
// Suggestions for the job forms' area box and Find Jobs' "Near" box.
app.locals.areaNames = [...new Set(geo.ALL_AREAS.map((a) => a.name))].sort();
app.locals.nearPlaces = [...geo.ALL_AREAS.map((a) => a.cityLabel), ...Object.keys(geo.CITIES)].sort();
app.locals.screening = screening;
app.locals.rejectReasons = rejectReasons;
app.locals.jobExtras = { EDUCATION: jobNeeds.EDUCATION, PERKS: jobNeeds.PERKS, ITEMS: jobNeeds.ITEMS };
app.locals.educationOf = jobNeeds.educationOf;
// Mobile-only job seekers (identity.js): no email to show or write to.
app.locals.realEmail = identity.realEmail;
app.locals.contactLabel = identity.contactLabel;
// The job seeker's own name for the account sidebar, on pages that don't load their profile.
app.locals.candidateNameOf = (email) => { const c = email && candidateAccounts.helpers.candidateOf(email); return (c && c.profile && c.profile.name) || ''; };
// Links to the biggest cities' job pages (partials/job-landing-links).
app.locals.majorCityPages = ['Mumbai', 'Delhi', 'Bengaluru', 'Hyderabad', 'Chennai', 'Pune', 'Kolkata', 'Ahmedabad', 'Jaipur', 'Lucknow', 'Indore', 'Kochi'].map((c) => geo.cityPageBySlug(geo.citySlug(c)));
app.locals.jobPath = jobPath;
app.locals.matchWeights = jobMatch.weightsOf;
app.locals.matchFactors = jobMatch.FACTORS;
app.locals.matchDefaults = jobMatch.DEFAULT_WEIGHTS;
// Resume links in pages are signed and expire, so a copied link stops working.
app.locals.signedLink = (url) => downloadLinks.signed(url);
// Chat link for a candidate's mobile number (10-digit Indian numbers get +91).
app.locals.waLink = (phone) => {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = `91${d}`;
  return d.length >= 10 ? `https://wa.me/${d}` : '';
};
app.locals.workLabel = (key) => (WORK_KINDS.find((c) => c.key === key) || WORK_KINDS[0]).label;
// The contact details actually set in Settings: the starter placeholders
// (+91 00000 00000, "Your office address…") are never shown or linked.
app.locals.realContact = (s) => ({
  phone: s.phone && !/0{5}/.test(s.phone) ? s.phone : '',
  whatsapp: /^\d{10,15}$/.test(s.whatsapp || '') && !/0{6}/.test(s.whatsapp) ? s.whatsapp : '',
  address: s.address && !/your office address/i.test(s.address) ? s.address : '',
});
// Only real testimonials saved in Settings; none means the section is hidden.
app.locals.testimonialsFor = (s) => (Array.isArray(s.testimonials) ? s.testimonials : []);
app.locals.maxTestimonials = MAX_TESTIMONIALS;
app.locals.maxTeam = require('./content').MAX_TEAM;
app.locals.pricedServices = require('./content').PRICED_SERVICES;
app.locals.maxRecruitCities = require('./content').MAX_RECRUIT_CITIES;
app.locals.cityPages = geo.CITY_PAGES;
// The cities the owner chose for "Recruitment agency in <city>" pages.
const recruitCities = () => (site.recruitCities || []).map(geo.cityPageBySlug).filter(Boolean);
app.locals.recruitCities = recruitCities;
app.locals.sourceName = (s) => require('./reports').sourceName(s);
// The Grievance Officer: their own email when given, otherwise the site email.
app.locals.grievanceOf = (s) => {
  const g = s.grievance || {};
  return { name: g.name || '', designation: g.designation || '', email: g.email || s.email, phone: g.phone || '' };
};
app.locals.priceOf = (s, slug) => (s.pricing && s.pricing[slug]) || '';
// Google Analytics (public pages, after consent) and Search Console's ownership tag.
app.locals.gaId = GA_ID;
app.locals.searchConsoleToken = /^[\w-]{10,100}$/.test(process.env.GOOGLE_SITE_VERIFICATION || '') ? process.env.GOOGLE_SITE_VERIFICATION : '';
// The company behind the site (Admin → Settings → About the company).
app.locals.companyOf = (s) => ({ operator: 'Raigozen Private Limited', cin: '', founded: '', story: '', mission: '', vision: '', capabilities: [], team: [], ...(s.company || {}) });
// "Hireriv is a recruitment and staffing brand operated by Raigozen Private Limited, India."
app.locals.brandLine = (s) => `${s.name} is a recruitment and staffing brand operated by ${app.locals.companyOf(s).operator}, India.`;
// Where an employer enquiry is: New → Contacted → Requirement received → Candidates shared → Closed.
const enquiryStats = require('./enquiry-stats');
const HIRE_FOLLOW_UPS = enquiryStats.STATUSES;
app.locals.hireFollowUps = HIRE_FOLLOW_UPS;
app.locals.formatIst = interviews.formatIst;
// The pill colour for a hiring stage ("On hold" → st-on-hold).
app.locals.stageClass = (s) => `st-${String(s || 'New').toLowerCase().replace(/\s+/g, '-')}`;
app.locals.stageLabel = require('./ats').label;
app.locals.feedbackSummary = interviews.feedbackSummary;
// Fingerprint the CSS/JS so browsers fetch fresh copies after every change,
// despite the 1-hour static cache. Outside production the fingerprint follows
// edits to the files, so a stylesheet change shows on the next refresh
// without restarting the server.
const ASSET_FILES = ['public/css/style.css', 'public/js/main.js', 'public/img/icons/icon-192.png'].map((f) => path.join(__dirname, f));
const assetFingerprint = { stamp: '', value: '' };
function currentAssetVersion() {
  const stamp = ASSET_FILES.map((f) => fs.statSync(f).mtimeMs).join(':');
  if (stamp !== assetFingerprint.stamp) {
    assetFingerprint.stamp = stamp;
    const hash = crypto.createHash('sha1');
    for (const file of ASSET_FILES) hash.update(fs.readFileSync(file));
    assetFingerprint.value = hash.digest('hex').slice(0, 10);
  }
  return assetFingerprint.value;
}
if (process.env.NODE_ENV === 'production') app.locals.assetVersion = currentAssetVersion();
else Object.defineProperty(app.locals, 'assetVersion', { enumerable: true, get: currentAssetVersion });
app.locals.formatDate = (d) =>
  new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
// "Closes in 3 days" on job cards during a job's last week.
// Days left to apply during a job's last week, else null.
function daysLeft(job) {
  if (job.status !== 'open' || !job.closesOn) return null;
  const left = Math.round((Date.parse(job.closesOn) - Date.parse(todayIst())) / 86400000);
  return left > 7 || left < 0 ? null : left;
}
app.locals.closingSoon = (job) => {
  const left = daysLeft(job);
  return left === null ? '' : left === 0 ? 'Last day today' : left === 1 ? 'Closes tomorrow' : `Closes in ${left} days`;
};
app.locals.daysAgo = (d) => {
  const days = Math.floor((Date.now() - new Date(d)) / 86400000);
  return days <= 0 ? 'Today' : days === 1 ? '1 day ago' : `${days} days ago`;
};

// Per-page SEO defaults; routes override these through render locals.
app.use((req, res, next) => {
  closeExpiredJobs();
  Object.assign(res.locals, {
    canonical: BASE_URL + req.path,
    // Signed-in areas skip the public-site extras (newsletter band, WhatsApp button).
    workspace: /^\/(admin|employer|account|feedback|notifications)(\/|$)/.test(req.path),
    ogImage: `${BASE_URL}/og/site.png?v=${og.siteVersion(site)}`,
    ogImageAlt: `${site.name}: ${site.tagline}`,
    metaDescription: `${site.name} – ${site.tagline}. Permanent, contract and executive staffing across Technology, Finance, BFSI, Sales, Marketing, Healthcare, Manufacturing, Logistics and more.`,
    // A page's whole <title> when it should not end in "| Hireriv" (the homepage).
    fullTitle: '',
    jsonLd: null,
    noindex: req.path.startsWith('/admin'),
    toJsonLd: seo.toJsonLd,
  });
  next();
});

// Share preview images for WhatsApp, LinkedIn, Facebook and X.
const og = ogImages.create({ baseUrl: BASE_URL });
const sendPng = (res) => (png) => res.type('image/png').set('Cache-Control', 'public, max-age=604800').send(png);
app.get('/og/site.png', (req, res, next) => og.site(site).then(sendPng(res), next));
app.get('/og/jobs/:id.png', (req, res, next) => {
  const job = jobs.find((j) => j.id === req.params.id && isLive(j));
  if (!job) return next();
  og.job(job, site).then(sendPng(res), next);
});

// The installable app: manifest, service worker and offline page (pwa.js).
pwa.register(app, { site, assetVersion: () => app.locals.assetVersion, analytics: siteAnalytics, push, sameOrigin });

app.get('/robots.txt', (req, res) =>
  staging.on ? res.type('text/plain').send(staging.robots()) : res.type('text/plain').send(`User-agent: *
Disallow: /admin
Disallow: /api/
Disallow: /account
Disallow: /candidate
Disallow: /employer
Disallow: /client
Disallow: /crm/
Disallow: /feedback
Disallow: /notifications
Disallow: /saved
Disallow: /staffing
Disallow: /worker
Disallow: /job-alerts/
Disallow: /appeal/
Disallow: /healthz
Allow: /employers

Sitemap: ${BASE_URL}/sitemap.xml
`)
);

// Role pages, and role pages in a city, that have real live jobs.
function rolePagesWithJobs() {
  const live = openJobs().filter((j) => !isSample(j));
  return ROLE_PAGES.flatMap((r) => {
    const found = roleJobs(live, r);
    return found.length ? [rolePath(r), ...geo.CITY_PAGES.filter((c) => found.some((j) => c.locations.includes(j.location))).map((c) => rolePath(r, c))] : [];
  });
}
// Need pages, and need pages in a city, that have real live jobs.
function needPagesWithJobs() {
  const live = openJobs().filter((j) => !isSample(j));
  return NEED_PAGES.flatMap((x) => {
    const found = needJobs(live, x);
    if (!found.length) return [];
    return [needPath(x), ...(x.noCity ? [] : geo.CITY_PAGES.filter((c) => found.some((j) => c.locations.includes(j.location))).map((c) => needPath(x, c)))];
  });
}
// ---------- states ----------
// One page per state (/jobs/state/maharashtra): the open jobs in all its cities.
const STATE_PAGES = [...new Set(Object.values(search.CITY_STATE))].sort().map((name) => ({
  name, slug: geo.citySlug(name), cities: Object.keys(search.CITY_STATE).filter((c) => search.CITY_STATE[c] === name),
}));
const statePageBySlug = (slug) => STATE_PAGES.find((s) => s.slug === slug) || null;
const statePageOf = (city) => STATE_PAGES.find((s) => s.cities.includes(city)) || null;
const statePath = (s) => `/jobs/state/${s.slug}`;
const inCities = (list, cities) => list.filter((j) => cities.includes(j.location));
const statePagesWithJobs = () => { const live = openJobs().filter((j) => !isSample(j)); return STATE_PAGES.filter((s) => inCities(live, s.cities).length); };
app.locals.statePages = STATE_PAGES;
// "All jobs in Maharashtra (12)" for a city, or null when the city's state is unknown.
app.locals.stateJobsLink = (city) => {
  const s = statePageOf(String(city || '').trim());
  return s ? { name: s.name, href: statePath(s), count: inCities(openJobs(), s.cities).length } : null;
};
const cityPagesWithJobs = () => { const live = openJobs().filter((j) => !isSample(j)); return geo.CITY_PAGES.filter((c) => live.some((j) => c.locations.includes(j.location))); };
const workPagesWithJobs = () => { const live = openJobs(); return catalog.WORK_PAGES.filter((x) => live.some((j) => workOf(j) === x.work)).map((x) => `/jobs/${x.slug}`); };
const industryPagesWithJobs = () => { const live = openJobs(); return catalog.JOB_INDUSTRIES.filter((x) => live.some((j) => x.categories.includes(j.category))).map((x) => `/jobs/industry/${x.slug}`); };
app.get('/sitemap.xml', (req, res) =>
  res.type('application/xml').send(seo.sitemap(BASE_URL, { jobs: openJobs().filter((j) => !isSample(j)), posts: livePosts(), staticPaths: ['/', '/jobs', ...govJobs.sitemapPaths(), ...workPagesWithJobs(), ...industryPagesWithJobs(), ...cityPagesWithJobs().map((c) => `/jobs/in/${c.slug}`), ...(statePagesWithJobs().length ? ['/jobs/states'] : []), ...statePagesWithJobs().map(statePath), ...areaPagesWithJobs(), ...rolePagesWithJobs(), ...needPagesWithJobs(), ...salaryPagesWithData(), ...(trustHooks.companyPaths().length ? ['/companies'] : []), ...trustHooks.companyPaths(), '/salary-calculator', '/interview-tips', ...ROLE_PAGES.filter((r) => interviewTips.forRole(r.key)).map((r) => tipsPath(r)), '/categories', '/job-seekers', '/employers', ...app.locals.hireRoles.map((r) => r.href), ...recruitCities().map((c) => `/recruitment-agency/${c.slug}`), '/hire', '/services', ...catalog.SERVICES.map((x) => `/services/${x.slug}`), '/industries', ...catalog.INDUSTRIES.map((x) => `/industries/${x.slug}`), '/about', '/blog', '/contact', '/privacy', '/terms', '/service-terms', '/pricing', '/company-profile', '/job-posting-policy', '/help/job-terms', '/accessibility'] }))
);

// Things a new install still needs before it is ready for visitors, shown to
// Admins on the dashboard until they are done.
function setupTodo() {
  const todo = [];
  const settings = '/admin?tab=settings';
  const backupProblem = backups.warning();
  if (backupProblem) todo.push({ text: backupProblem, href: '/admin?tab=settings#backups' });
  if (/0{5}/.test(site.phone) || /^\d{2}0+$/.test(site.whatsapp)) todo.push({ text: 'Add your real phone and WhatsApp numbers', href: settings });
  if (!site.address || /^your office address/i.test(site.address)) todo.push({ text: 'Add your office address', href: settings });
  if (!(site.grievance && site.grievance.name)) todo.push({ text: 'Name your Grievance Officer for the privacy policy and terms', href: '/admin?tab=settings#grievance' });
  if (!Object.values(site.social || {}).some((u) => /^https?:\/\//.test(u))) todo.push({ text: 'Add your LinkedIn or other social links (icons stay hidden until you do)', href: settings });
  const b = site.billing || {};
  if (!b.legalName || !b.gstin || !b.bank) todo.push({ text: 'Add your legal name, GSTIN and bank details for invoices', href: settings });
  if (!process.env.SMTP_HOST) todo.push({ text: 'Set up email sending (SMTP_HOST). Until then emails are only saved to data/outbox' });
  if (process.env.NODE_ENV === 'production' && !process.env.SITE_URL) todo.push({ text: 'Set SITE_URL to your live https:// address' });
  for (const problem of notify.problems()) todo.push({ text: `Email delivery: ${problem}`, href: '/admin/notifications' });
  const overdueEnquiries = readSubmissions('hire-requests').filter(hireOverdue).length;
  if (overdueEnquiries) todo.push({ text: `${overdueEnquiries} employer enquir${overdueEnquiries === 1 ? 'y has' : 'ies have'} not been contacted within one working day`, href: '/admin?tab=hire-requests' });
  const waitingJobs = jobs.filter((j) => j.status === 'pending').length;
  if (waitingJobs) todo.push({ text: `${waitingJobs} employer job${waitingJobs === 1 ? ' is' : 's are'} waiting for your review`, href: '/admin?tab=jobs' });
  const waitingClients = clients.read().filter((c) => c.active && c.selfSignup && c.emailVerifiedAt && !c.approvedAt).length;
  if (waitingClients) todo.push({ text: `${waitingClients} new employer${waitingClients === 1 ? '' : 's'} signed up and ${waitingClients === 1 ? 'needs' : 'need'} approving`, href: '/admin?tab=clients' });
  if (!team.requires2fa()) todo.push({ text: 'Protect team sign-ins: turn on two-step sign-in for yourself, then require it for the team', href: '/admin/security' });
  return todo;
}

// ---------- pages ----------
app.get('/', (req, res) => {
  // Opened from the home-screen icon (the manifest's start_url).
  if (req.query.source === 'pwa') siteAnalytics.track('app-launch', /Mobi|Android|iPhone|iPad/.test(req.get('User-Agent') || '') ? 'Phone or tablet' : 'Computer', req);
  const live = openJobs();
  const featured = live.filter((j) => !isSample(j)).slice(0, 6);
  res.render('index', {
    title: 'Find Jobs & Hire Staff Across India', page: 'home', jobs: featured,
    fullTitle: `${site.name} – Find Jobs & Recruitment Staffing Services in India`,
    metaDescription: `Find IT and non-IT jobs across India. ${site.name} by Raigozen offers recruitment, permanent hiring, bulk hiring and contract staffing solutions.`, posts: livePosts().slice(0, 3), locations: jobLocations(),
    categoryGroups: groupCategories(jobCategories()), groups: fromJobs('groups', () => groupCounts(live)), jsonLd: seo.homePage(site, BASE_URL, { faqs: homeFaqs(site) }), homeServices: HOME_SERVICES,
    popularRoles: fromJobs('roles', () => popularRoles(live.filter((j) => !isSample(j)))), topCities: fromJobs('cities', () => topCities(live.filter((j) => !isSample(j)))),
  });
});

// The homepage FAQ: shown on the page and given to Google as FAQPage data, so the two never differ.
const homeFaqs = (site) => [
  ['Is it free for job seekers?', `Yes. Registering, applying and getting a job through ${site.name} is always free. Nobody from ${site.name} will ever ask you for money for a job; if anyone does, report it to us.`],
  ['How do I apply for a job?', 'Search for a job, open it and tap Apply. With a free profile you apply in one tap and can follow every application from your account.'],
  ['Are the jobs real?', 'Yes. Only real vacancies from employers are listed, and our team checks each one before it goes live. You can report any job that looks wrong.'],
  ['What kind of hiring do you help employers with?', 'IT recruitment, non-IT recruitment, bulk hiring and contract staffing across India, plus executive search, background verification and training.'],
  ['How quickly can you share candidates?', 'It depends on the role and the city. We agree a timeline with you at the start and keep you updated each week.'],
  ['How do employers get started?', 'Send the enquiry form above, use the full hiring form, or call or WhatsApp us. A recruiter calls you back to understand the role and agree the terms before any work starts.'],
];
app.locals.homeFaqs = homeFaqs;
// The four services the homepage leads with, for employers.
const HOME_SERVICES = catalog.PRIORITY_SERVICES.map((s) => ({ name: { 'bulk-rpo-hiring': 'Bulk Hiring', 'contract-staffing': 'Contract Staffing' }[s.slug] || s.name, icon: s.icon, href: `/services/${s.slug}`, text: s.card, photo: s.photo || `svc-${s.slug}` }));
const groupCounts = (list) => JOB_GROUPS.map((g) => ({ ...g, count: list.filter((j) => inGroup(g, j)).length }));
// The homepage's quick ways in: common roles (each a keyword search, named in
// the page's language under "roles") and the cities with the most live jobs.
const POPULAR_ROLES = [
  ['delivery', 'delivery', 'i-box'], ['driver', 'driver', 'i-steering'], ['telecaller', 'telecaller', 'i-headset'], ['sales', 'sales', 'i-target'],
  ['dataEntry', 'data entry', 'i-chart'], ['warehouse', 'warehouse', 'i-box'], ['security', 'security', 'i-shield'], ['electrician', 'electrician', 'i-bolt'],
  ['cook', 'cook', 'i-utensils'], ['accountant', 'accountant', 'i-finance'], ['nurse', 'nurse', 'i-health'], ['developer', 'developer', 'i-code'],
];
// Each role also has its own pages, /jobs/role/<slug> and /jobs/role/<slug>/in/<city>.
const ROLE_PAGES = POPULAR_ROLES.map(([key, q, icon]) => {
  const label = { dataEntry: 'Data entry', security: 'Security guard' }[key] || key[0].toUpperCase() + key.slice(1);
  return { key, q, icon, label, slug: label.toLowerCase().replace(/ /g, '-') };
});
const rolePageBySlug = (slug) => ROLE_PAGES.find((r) => r.slug === slug) || null;
const rolePath = (role, city) => `/jobs/role/${role.slug}${city ? `/in/${city.slug}` : ''}`;
app.locals.rolePages = ROLE_PAGES;
// The roles shown on the homepage, in this order (every role keeps its own pages).
const HOME_ROLES = ['telecaller', 'sales', 'warehouse', 'accountant', 'developer', 'electrician'];
const popularRoles = (live) => HOME_ROLES.map((k) => ROLE_PAGES.find((r) => r.key === k)).map((r) => ({ key: r.key, icon: r.icon, href: rolePath(r), count: search.searchJobs(live, { q: r.q }).jobs.length }));
// Pages for what job seekers ask for first: working from home, part-time,
// night shifts, jobs for freshers, walk-in interviews and jobs that need no
// English. /jobs/<slug>, and (except working from home) /jobs/<slug>/in/<city>.
const NEED_PAGES = [
  { slug: 'work-from-home', popular: true, label: 'Work from home', name: 'Work from home jobs', noCity: true, query: 'mode=Remote', matches: (j) => j.mode === 'Remote',
    about: 'Jobs you do from home: telecalling, customer support, data entry, content, IT and more, with the pay and hours on every listing.',
    tip: 'A real work-from-home job never asks you to pay for a kit, a laptop, training or "registration". Report any that does.' },
  { slug: 'part-time', popular: true, label: 'Part-time', name: 'Part-time jobs', query: 'type=Part-time', matches: (j) => j.type === 'Part-time',
    about: 'Part-time jobs for students, home-makers and anyone who wants a few hours of work a day, with the hours and pay on every listing.',
    tip: 'Check the working hours and days on the listing, and say which hours suit you when you apply.' },
  { slug: 'night-shift', label: 'Night shift', name: 'Night shift jobs', query: 'shift=Night', matches: (j) => j.shift === 'Night',
    about: 'Night shift jobs in warehouses, security, hospitals, hotels, BPOs and factories. Many pay a night allowance or give transport.',
    tip: 'Ask whether the employer gives transport or a night allowance, and check the listing for the hours.' },
  { slug: 'freshers', popular: true, label: 'Freshers', name: 'Jobs for freshers', query: 'experience=fresher', matches: (j) => search.searchJobs([j], { experience: 'fresher' }).jobs.length > 0,
    about: 'Jobs that take freshers: no work experience needed. Many train you on the job, from delivery and retail to office and IT roles.',
    tip: 'No experience? Make a resume from your profile and say what work you want and what you are good at.' },
  { slug: 'walk-in', popular: true, label: 'Walk-in interviews', name: 'Walk-in interview jobs', query: 'walkin=1', matches: (j) => jobNeeds.walkInOpen(j, todayIst()),
    about: 'Jobs with walk-in interviews: go to the address on the listing on the walk-in days and meet the employer the same day.',
    tip: 'Take a photo ID and your resume if you have one. Check the walk-in days and time on the listing before you go.' },
  { slug: 'no-english', popular: true, label: 'No English needed', name: 'Jobs with no English needed', query: 'english=none', matches: (j) => j.english === 'None',
    about: 'Jobs where the employer says no English is needed: driving, delivery, warehouse, security, housekeeping, cooking, factory and more.',
    tip: 'Say on your profile which languages you speak: many employers look for Hindi, Marathi, Tamil or other local languages.' },
  { slug: '10th-pass', popular: true, label: '10th pass', name: '10th pass jobs', query: 'education=10th', matches: (j) => jobNeeds.fitsEducation(j, '10th'),
    about: 'Jobs open to people who passed 10th: delivery, warehouse, security, retail, factory, driving and more, with the pay on every listing.',
    tip: 'Keep your 10th marksheet ready: many employers ask to see it at the interview. Never pay for a "certificate" or a job.' },
  { slug: '12th-pass', label: '12th pass', name: '12th pass jobs', query: 'education=12th', matches: (j) => jobNeeds.fitsEducation(j, '12th'),
    about: 'Jobs open to people who passed 12th: telecalling, customer support, data entry, sales, retail, delivery and more.',
    tip: 'Add your education to your profile so jobs that fit it come first.' },
  { slug: 'iti-diploma', label: 'ITI / Diploma', name: 'ITI and diploma jobs', query: 'education=iti', matches: (j) => jobNeeds.fitsEducation(j, 'iti'),
    about: 'Jobs for ITI and diploma holders: electrician, fitter, welder, machine operator, technician, maintenance and more.',
    tip: 'Put your trade and any licence (for example a wireman licence) on your profile: employers search for them.' },
  { slug: 'two-wheeler', label: 'Two-wheeler jobs', name: 'Jobs for people with a two-wheeler', query: 'needs=bike', matches: (j) => jobNeeds.needsAllOf(j, ['bike']),
    about: 'Jobs where you use your own bike or scooter: delivery, field sales, collections, field service and more. Many pay a petrol allowance on top of the salary.',
    tip: 'Ask whether petrol and phone data are paid, and keep your licence, RC and insurance ready for the interview.' },
  { slug: 'driving-licence', label: 'Driving licence jobs', name: 'Jobs that need a driving licence', query: 'needs=licence', matches: (j) => jobNeeds.needsAllOf(j, ['licence']),
    about: 'Jobs for people with a driving licence: car, cab, tempo and truck drivers, delivery riders and field roles. The licence type is on each listing.',
    tip: 'Check which licence the job needs (two-wheeler, LMV or heavy vehicle) and carry the original to the interview.' },
  { slug: 'immediate-joining', popular: true, label: 'Immediate joining', name: 'Immediate joining jobs', query: 'joining=immediate', matches: (j) => jobNeeds.startsNow(j),
    about: 'Jobs that need people who can start straight away: delivery, warehouse, security, retail, telecalling and more. Apply today and you could be working this week.',
    tip: 'Keep your ID, bank details and photos ready: employers who hire fast often ask for them on the first day.' },
  { slug: 'daily-payment', popular: true, label: 'Daily / weekly payment', name: 'Jobs with daily or weekly payment', query: 'perk=dailypay', matches: (j) => jobNeeds.hasPerks(j, ['dailypay']),
    about: 'Jobs that pay every day or every week instead of once a month: delivery, loading, events, construction, helpers and more.',
    tip: 'Ask how the money is paid (cash, UPI or bank) and get the daily or weekly rate in writing. Never pay to be "registered" for daily work.' },
  { slug: 'joining-bonus', label: 'Joining bonus', name: 'Jobs with a joining bonus', query: 'perk=joiningbonus', matches: (j) => jobNeeds.hasPerks(j, ['joiningbonus']),
    about: 'Jobs that pay a bonus when you join: delivery, warehouse, telecalling, sales and more. The bonus and when it is paid are on each listing.',
    tip: 'Ask when the joining bonus is paid (on the first day, after a month or after three) and what you must do to get it.' },
  { slug: 'replies-fast', label: 'Replies fast', name: 'Jobs where the hiring team replies fast', query: 'replies=fast', matches: (j) => Boolean(app.locals.responseLabel(j)),
    about: 'Jobs whose hiring team usually opens applications within 3 days, worked out from how quickly they opened real applications in the last 90 days.',
    tip: 'Apply with your phone number switched on: teams that reply fast often call the same day or the next.' },
  { slug: 'with-accommodation', label: 'Stay / room given', name: 'Jobs with accommodation', query: 'perk=stay', matches: (j) => jobNeeds.hasPerks(j, ['stay']),
    about: 'Jobs where the employer gives a place to stay, so you can take work in another city: factories, warehouses, hotels, security and more.',
    tip: 'Ask what the stay costs, if anything, and check "Costs the worker pays" on the listing. Never pay a deposit to an agent.' },
];
const needPageBySlug = (slug) => NEED_PAGES.find((x) => x.slug === slug) || null;
const needPath = (need, city) => `/jobs/${need.slug}${city && !need.noCity ? `/in/${city.slug}` : ''}`;
app.locals.needPages = NEED_PAGES;
// The 8 shown first under "Popular searches"; the rest fold under "More ways to find jobs".
app.locals.popularNeedPages = NEED_PAGES.filter((x) => x.popular);
// Live jobs for a need, optionally in one city.
const needJobs = (live, need, city) => live.filter((j) => need.matches(j) && (!city || city.locations.includes(j.location)));
// Live jobs for a role, as its keyword search finds them, optionally in one city.
const roleJobs = (live, role, city) => search.searchJobs(live, { q: role.q }).jobs.filter((j) => !city || city.locations.includes(j.location));
// Pay figures come only from jobs that are this role by title or category: a
// keyword search also finds, say, an IT job that mentions "delivery pipelines".
const roleTitled = (role) => (j) => `${j.title} ${j.category}`.toLowerCase().includes(role.q);
const rolePayJobs = (live, role, city) => roleJobs(live, role, city).filter(roleTitled(role));
function topCities(live, n = 8) {
  const counts = {};
  for (const j of live) { const c = geo.cityPageFor(j.location); if (c) counts[c.name] = (counts[c.name] || 0) + 1; }
  // Big cities fill the grid on a new site with few jobs.
  for (const c of ['Mumbai', 'Delhi', 'Bengaluru', 'Hyderabad', 'Chennai', 'Pune', 'Kolkata', 'Ahmedabad']) if (!(c in counts)) counts[c] = 0;
  return Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n).map(([name, count]) => ({ name, count, href: `/jobs/in/${geo.citySlug(name)}` }));
}

// Job Categories: the category groups, then every category by kind of work.
app.get('/categories', (req, res) => {
  const live = openJobs();
  res.render('categories', {
    title: 'Job Categories', page: 'categories', groups: groupCounts(live), categoryGroups: groupCategories(jobCategories()),
    categoryCounts: live.reduce((n, j) => ({ ...n, [j.category]: (n[j.category] || 0) + 1 }), {}),
    metaDescription: `Browse jobs by category on ${site.name}: office, IT, finance and sales roles, and skilled, factory, delivery, healthcare, construction, retail and hospitality work across India.`,
  });
});
app.get('/staffing-solutions', (req, res) => res.redirect(301, '/services'));

const JOBS_PAGE_SIZE = 20;
// Search filters from a query string, shared by Find Jobs and /api/jobs. Bad
// values are dropped and listed in `errors`: the page ignores them, the API
// refuses the request. The API's names (keyword, city, employmentType…) work too.
const EMPLOYMENT_KEYS = { full_time: 'Full-time', part_time: 'Part-time', contract: 'Contract', temporary: 'Temporary', gig: 'Daily wage / Gig', apprenticeship: 'Apprenticeship', internship: 'Internship' };
const ARRANGEMENT_KEYS = { on_site: 'On-site', hybrid: 'Hybrid', remote: 'Remote', field: 'Field work', client_site: 'Client site' };
function jobFilters(query) {
  const errors = [];
  const one = (...keys) => {
    for (const k of keys) {
      const v = Array.isArray(query[k]) ? query[k][0] : query[k];
      if (v !== undefined && String(v).trim() !== '') return { key: k, value: String(v).trim().slice(0, 100) };
    }
    return { key: keys[0], value: '' };
  };
  const pick = (keys, ok, map = {}) => {
    const { key, value } = one(...keys);
    const v = map[value] || value;
    if (!v) return '';
    if (ok(v)) return v;
    errors.push(`${key} is invalid`);
    return '';
  };
  const cities = jobLocations();
  const f = {
    q: one('q', 'keyword').value,
    location: pick(['location', 'city', 'state'], (v) => v === 'Remote' || cities.includes(v) || search.statesOf(cities).includes(v)),
    categories: [],
    type: pick(['type', 'employmentType'], (v) => JOB_TYPES.includes(v), EMPLOYMENT_KEYS),
    mode: pick(['mode', 'workArrangement'], (v) => modes.includes(v), ARRANGEMENT_KEYS),
    work: pick(['work'], (v) => WORK_KEYS.includes(v)),
    group: pick(['group'], (v) => JOB_GROUPS.some((g) => g.key === v)),
    experience: pick(['experience'], (v) => search.EXPERIENCE_LEVELS.some((l) => l.key === v)),
    minPay: 0,
    skills: [],
    company: one('company').value,
    shift: pick(['shift'], (v) => SHIFTS.includes(v)),
    // "My English is …": jobs that need that much or less.
    english: pick(['english'], (v) => Boolean(jobNeeds.englishFromKey(v))).toLowerCase(),
    // "My education is …": jobs whose minimum it meets (job-needs.js).
    education: pick(['education'], (v) => ['below', ...jobNeeds.EDUCATION_KEYS.filter((k) => k !== 'none')].includes(v)),
    // Perks every job must give: ?perk=food&perk=stay or ?perks=food,stay.
    perks: [],
    // An area of the chosen city (geo.js areas), by its slug.
    area: pick(['area'], (v) => geo.ALL_AREAS.some((a) => a.slug === v)),
    // Things the person doesn't have: ?without=bike&without=laptop leaves out jobs needing them.
    without: [],
    // Things the person has: ?needs=bike lists only jobs that need them (the two-wheeler page).
    needs: [],
    // Walk-in interviews that haven't ended.
    walkin: pick(['walkin', 'walkIn'], (v) => ['1', 'true', 'yes'].includes(v)) ? '1' : '',
    // Jobs that need people who can start straight away.
    joining: pick(['joining'], (v) => v === 'immediate'),
    // Jobs whose hiring team usually opens applications within 3 days (response-time.js).
    replies: pick(['replies'], (v) => v === 'fast'),
    sort: pick(['sort'], (v) => search.SORTS.includes(v)),
    // Jobs near me (geo.js): a rounded position, a PIN code or a city, and a radius in km.
    near: one('near').value,
    within: 0,
  };
  for (const p of [].concat(query.perk ?? [], String([].concat(query.perks ?? []).join(',')).split(',')).map((x) => String(x).trim()).filter(Boolean).slice(0, 10)) {
    if (jobNeeds.PERK_KEYS.includes(p)) { if (!f.perks.includes(p)) f.perks.push(p); } else errors.push('perk is invalid');
  }
  for (const k of [].concat(query.without ?? []).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean).slice(0, 10)) {
    if (jobNeeds.ITEM_KEYS.includes(k)) { if (!f.without.includes(k)) f.without.push(k); } else errors.push('without is invalid');
  }
  for (const k of [].concat(query.needs ?? []).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean).slice(0, 10)) {
    if (jobNeeds.ITEM_KEYS.includes(k)) { if (!f.needs.includes(k)) f.needs.push(k); } else errors.push('needs is invalid');
  }
  const within = one('within').value;
  if (within) {
    if (geo.RADII.includes(Number(within))) f.within = Number(within);
    else errors.push('within is invalid');
  }
  // Skills: repeated (?skill=Forklift&skill=Excel) or comma-separated (?skills=Forklift, Excel).
  const skillList = [].concat(query.skill ?? [], String([].concat(query.skills ?? []).join(',')).split(',')).map((x) => String(x).trim()).filter(Boolean);
  for (const sk of skillList) {
    if (sk.length > 40) { errors.push('each skill must be 40 characters or fewer'); continue; }
    if (!f.skills.some((x) => x.toLowerCase() === sk.toLowerCase())) f.skills.push(sk);
  }
  if (f.skills.length > MAX_SKILL_FILTERS) { errors.push(`choose up to ${MAX_SKILL_FILTERS} skills`); f.skills = f.skills.slice(0, MAX_SKILL_FILTERS); }
  const known = jobCategories();
  for (const c of [].concat(query.category ?? [], query.categories ?? []).map(String).filter(Boolean).slice(0, 20)) {
    if (known.includes(c)) { if (!f.categories.includes(c)) f.categories.push(c); } else errors.push('category is invalid');
  }
  const pay = one('minPay').value;
  if (pay) {
    if (/^\d{1,8}$/.test(pay) && Number(pay) > 0) f.minPay = Number(pay);
    else errors.push('minPay is invalid');
  }
  return { filters: f, errors: [...new Set(errors)] };
}
const MAX_SKILL_FILTERS = 5;
// The search itself: live jobs, these filters, the category group and kind of
// work on top. `skipWork` gives the counts for the kind-of-work tabs.
// Words typed in Hindi or Telugu are searched as the English words jobs use,
// and a place, job type, work arrangement or shift named that way becomes a
// filter (i18n.js). Filters chosen on the page always win.
function localFilters(f) {
  if (!f.q) return f;
  const x = i18n.searchTerms(f.q);
  if (!x.changed) return f;
  const cities = jobLocations();
  const place = x.location && (x.location === 'Remote' || cities.includes(x.location) || search.statesOf(cities).includes(x.location)) ? x.location : '';
  return {
    ...f, q: x.q, location: f.location || place,
    type: f.type || (JOB_TYPES.includes(x.type) ? x.type : ''), mode: f.mode || (modes.includes(x.mode) ? x.mode : ''), shift: f.shift || (SHIFTS.includes(x.shift) ? x.shift : ''),
  };
}
function findJobs(list, f, { skipWork = false } = {}) {
  const group = JOB_GROUPS.find((g) => g.key === f.group);
  return search.searchJobs(list, localFilters(f), {
    extra: (j) => (!group || inGroup(group, j)) && (skipWork || !f.work || workOf(j) === f.work)
      && (!f.english || jobNeeds.fitsEnglish(j, jobNeeds.englishFromKey(f.english)))
      && (!f.walkin || jobNeeds.walkInOpen(j, todayIst()))
      && (!f.education || jobNeeds.fitsEducation(j, f.education))
      && (!(f.perks || []).length || jobNeeds.hasPerks(j, f.perks))
      && (!(f.without || []).length || jobNeeds.needsNoneOf(j, f.without))
      && (!(f.needs || []).length || jobNeeds.needsAllOf(j, f.needs))
      && (!f.joining || jobNeeds.startsNow(j))
      && (!f.replies || Boolean(app.locals.responseLabel(j)))
      && (!f.area || (geo.areaOf(j) || {}).slug === f.area),
    moreText: jobTranslations ? (j) => jobTranslations.searchText(j) : null,
  });
}
// Keywords with a typing slip and no results get one more try with the
// closest words from the live jobs ("devloper" → "developer").
function correctedFilters(list, f) {
  const better = f.q ? search.suggest(f.q, search.vocabulary(list)) : '';
  return better ? { ...f, q: better } : null;
}
// The filters as query parameters (repeated for several categories and skills).
const filterQuery = (f) => ({ q: f.q, group: f.group, work: f.work, category: f.categories, location: f.location, mode: f.mode, type: f.type, experience: f.experience, minPay: f.minPay || '', skill: f.skills || [], company: f.company || '', shift: f.shift || '', english: f.english || '', walkin: f.walkin || '', joining: f.joining || '', replies: f.replies || '', education: f.education || '', perk: f.perks || [], without: f.without || [], needs: f.needs || [], area: f.area || '', near: f.near || '', within: f.within || '', sort: f.sort });
const hasFilters = (f) => Boolean(f.q || f.group || f.work || f.categories.length || f.location || f.mode || f.type || f.experience || f.minPay || (f.skills || []).length || f.company || f.shift || f.english || f.walkin || f.joining || f.replies || f.education || (f.perks || []).length || (f.without || []).length || (f.needs || []).length || f.area || f.near);
// Jobs near a place: each job's distance, only those within the radius (when
// one is chosen), and nearest first unless another order was asked for.
// Remote jobs and jobs in several places have no distance and go last.
function nearJobs(list, f) {
  const near = geo.parseNear(f.near);
  if (!near || near.error) return { list, near, distances: {}, precise: {} };
  const distances = {};
  // Distances between an area (or the phone's position) and a job's area are
  // shown to the kilometre; to a city centre they are rough.
  const precise = {};
  const exactFrom = near.kind === 'gps' || near.kind === 'area';
  for (const j of list) {
    const km = geo.jobDistance(j, near.point);
    if (km === null) continue;
    distances[j.id] = Math.round(km);
    if (exactFrom && geo.areaOf(j)) precise[j.id] = true;
  }
  let out = f.within ? list.filter((j) => distances[j.id] !== undefined && distances[j.id] <= f.within) : list;
  if (!f.sort || f.sort === 'distance') out = out.map((j, i) => [j, i]).sort((a, b) => (distances[a[0].id] ?? Infinity) - (distances[b[0].id] ?? Infinity) || a[1] - b[1]).map((x) => x[0]);
  return { list: out, near, distances, precise };
}

app.get('/jobs', (req, res) => {
  const live = openJobs();
  let { filters: f } = jobFilters(req.query);
  const group = JOB_GROUPS.find((g) => g.key === f.group) || null;
  let found = findJobs(live, f);
  let corrected = null;
  if (!found.jobs.length) {
    const better = correctedFilters(live, f);
    const retry = better && findJobs(live, better);
    if (retry && retry.jobs.length) { corrected = { from: f.q, to: better.q }; f = better; found = retry; }
  }
  // Kind-of-work counts follow the other filters, so each tab says what it would show.
  const workCounts = nearJobs(findJobs(live, f, { skipWork: true }).jobs, f).list.reduce((n, j) => ({ ...n, [workOf(j)]: (n[workOf(j)] || 0) + 1 }), {});
  const nearby = nearJobs(found.jobs, f);
  found = { ...found, jobs: nearby.list, sort: nearby.near && !nearby.near.error && (!f.sort || f.sort === 'distance') ? 'distance' : found.sort };
  const { rows, pager } = paginate(found.jobs, { page: req.query.page, size: JOBS_PAGE_SIZE, query: filterQuery(f), path: '/jobs' });
  // Each active filter, with the link that removes it, for the "no results" help.
  const removeLink = (patch) => paginate([], { size: 1, query: { ...filterQuery(f), ...patch }, path: '/jobs' }).pager.urlFor(1);
  const payLabel = (n) => `₹${n.toLocaleString('en-IN')}+ a month`;
  const active = [
    f.q && { label: `“${f.q}”`, href: removeLink({ q: '' }) },
    group && { label: group.label, href: removeLink({ group: '' }) },
    f.work && { label: WORK_KINDS.find((w) => w.key === f.work).label, href: removeLink({ work: '' }) },
    ...f.categories.map((c) => ({ label: c, href: removeLink({ category: f.categories.filter((x) => x !== c) }) })),
    f.location && { label: f.location, href: removeLink({ location: '', area: '' }) },
    f.area && { label: (geo.ALL_AREAS.find((a) => a.slug === f.area) || {}).name, href: removeLink({ area: '' }) },
    f.mode && { label: f.mode, href: removeLink({ mode: '' }) },
    f.type && { label: f.type, href: removeLink({ type: '' }) },
    f.experience && { label: search.EXPERIENCE_LEVELS.find((l) => l.key === f.experience).label, href: removeLink({ experience: '' }) },
    f.minPay && { label: payLabel(f.minPay), href: removeLink({ minPay: '' }) },
    ...f.skills.map((sk) => ({ label: sk, href: removeLink({ skill: f.skills.filter((x) => x !== sk) }) })),
    f.company && { label: f.company, href: removeLink({ company: '' }) },
    f.shift && { label: `${f.shift} shift`, href: removeLink({ shift: '' }) },
    f.english && { label: req.t.t('jobs.englishOption', { level: req.t.t(`needs.english${jobNeeds.englishFromKey(f.english)}`) }), href: removeLink({ english: '' }) },
    f.walkin && { label: req.t.t('needs.walkInFilter'), href: removeLink({ walkin: '' }) },
    f.joining && { label: req.t.t('needs.immediateTag'), href: removeLink({ joining: '' }) },
    f.replies && { label: req.t.t('card.respondsFast'), href: removeLink({ replies: '' }) },
    f.education && { label: req.t.t('jobs.educationOption', { level: req.t.t(`needs.edu_${f.education}`) }), href: removeLink({ education: '' }) },
    ...(f.perks || []).map((p) => ({ label: req.t.t(`needs.perk_${p}`), href: removeLink({ perk: f.perks.filter((x) => x !== p) }) })),
    ...(f.needs || []).map((k) => ({ label: req.t.t('jobs.needsChip', { item: req.t.t(`needs.item_${k}`) }), href: removeLink({ needs: f.needs.filter((x) => x !== k) }) })),
    ...(f.without || []).map((k) => ({ label: req.t.t('jobs.withoutChip', { item: req.t.t(`needs.item_${k}`) }), href: removeLink({ without: f.without.filter((x) => x !== k) }) })),
    nearby.near && !nearby.near.error && { label: req.t.t(f.within ? 'near.chipWithin' : 'near.chip', { km: f.within, place: nearby.near.kind === 'gps' ? req.t.t('near.yourLocation') : nearby.near.label }), href: removeLink({ near: '', within: '', sort: f.sort === 'distance' ? '' : f.sort }) },
  ].filter(Boolean);
  // Signed-in candidates can save this search and get alerts for it.
  const candidateEmail = candidateAccounts.currentEmail(req);
  if (candidateEmail) res.set('Cache-Control', 'private, no-store');
  if (hasFilters(f) && pager.page === 1) siteAnalytics.track(found.jobs.length ? 'job-search' : 'job-search-empty', f.work ? WORK_KINDS.find((w) => w.key === f.work).label : '', req);
  if (hasFilters(f) && !found.jobs.length) siteAnalytics.track('job-search', '', req);
  res.render('jobs', {
    title: pager.page > 1 ? `Find Jobs – page ${pager.page}` : 'Find Jobs',
    page: 'jobs',
    results: rows,
    pager,
    // Pages of the unfiltered list are canonical; filtered views (internal
    // search results) stay out of search engines but their links are followed.
    canonical: `${BASE_URL}/jobs${pager.page > 1 && !hasFilters(f) ? `?page=${pager.page}` : ''}`,
    noindex: hasFilters(f) ? 'follow' : false,
    metaDescription: `Find jobs across India on ${site.name}: ${live.length} open roles in office, IT, finance and sales work, and skilled, factory, warehouse, delivery, retail and hospitality jobs. Salary, location and job type on every listing.`,
    filters: { ...f, category: f.categories[0] || '' },
    sort: found.sort,
    near: nearby.near,
    distances: nearby.distances,
    nearPrecise: nearby.precise || {},
    radii: geo.RADII,
    oneTap: candidateAccounts.oneTapFor(req),
    active,
    corrected,
    understood: (() => { const x = localFilters(f); return x !== f ? { q: x.q, place: x.location !== f.location ? x.location : '' } : null; })(),
    canSaveSearch: Boolean(candidateEmail),
    savedSearchQuery: filterQuery(f),
    shifts: SHIFTS,
    englishLevels: jobNeeds.ENGLISH_LEVELS,
    educationLevels: ['below', ...jobNeeds.EDUCATION_KEYS.filter((k) => k !== 'none')],
    perkKeys: jobNeeds.PERK_KEYS,
    itemKeys: jobNeeds.ITEM_KEYS,
    areaOptions: f.location ? geo.areasOf(f.location) : [],
    companies: [...new Set(live.filter((j) => !isSample(j)).map((j) => j.company))].sort((a, b) => a.localeCompare(b)),
    experienceLevels: search.EXPERIENCE_LEVELS,
    minPayOptions: search.MIN_PAY_OPTIONS.map((n) => ({ value: n, label: req.t.t('jobs.payOption', { amount: n.toLocaleString('en-IN') }) })),
    // A state that is also a city on the list (Delhi, Chandigarh, Goa) is offered once, as the city: both mean the same search.
    states: search.statesOf(jobLocations()).filter((s) => !jobLocations().includes(s)),
    group,
    categories: jobCategories(),
    categoryGroups: groupCategories(jobCategories()),
    workKinds: WORK_KINDS,
    workCounts,
    jobTypes: JOB_TYPES,
    typeCounts: countBy(live, 'type'),
    categoryCounts: countBy(live, 'category'),
    locations: jobLocations(),
    locationCounts: countBy(live, 'location'),
    modes,
    modeCounts: countBy(live, 'mode'),
  });
});

// Closed jobs keep their page (old links still resolve) but no longer take applications.
// "Apply on WhatsApp" opens a chat with the team, pre-filled with the job.
// Hidden while the WhatsApp number in Settings is still the placeholder.
const realWhatsapp = () => /^\d{10,15}$/.test(site.whatsapp || '') && !/^\d{2}0+$/.test(site.whatsapp);
// The job's screening questions (screening.js) go in the message, so the
// recruiter gets the answers there too.
const whatsappApplyLink = (job) => {
  if (!realWhatsapp()) return '';
  const qs = screening.publicQuestions(job);
  const asked = qs.length ? `\n\nMy answers to the job's questions:\n${qs.map((q, i) => `${i + 1}. ${q.text} `).join('\n')}\n\n` : ' ';
  return `https://wa.me/${site.whatsapp}?text=${encodeURIComponent(`Hi ${site.name}, I want to apply for ${job.title} in ${job.location} (job ${job.id}).${asked}My name is `)}`;
};

// The hiring contact shown to someone who applied: the employer's confirmed
// mobile when they share it, or our recruitment desk for jobs we post.
function hrContactFor(job) {
  if (job.createdBy === 'employer') {
    const c = trustHooks.hrContactFor(job);
    return c ? { ...c, desk: false } : null;
  }
  if (isSample(job) || !site.phone || /0{5}/.test(site.phone)) return null;
  return { name: '', phone: site.phone, whatsapp: realWhatsapp() ? site.whatsapp : '', desk: true };
}

// The listed areas of a city with open jobs, for its page.
function areasWithJobs(cityName) {
  const counts = new Map();
  for (const j of openJobs()) { const a = geo.areaOf(j); if (a && a.city === cityName) counts.set(a, (counts.get(a) || 0) + 1); }
  return [...counts].sort((x, y) => y[1] - x[1] || x[0].name.localeCompare(y[0].name)).map(([a, count]) => ({ label: a.name, count, href: areaPath(a) }));
}
const areaPath = (a) => `/jobs/in/${geo.citySlug(a.city)}/${a.slug}`;
// Area pages with real live jobs, for the sitemap.
const areaPagesWithJobs = () => [...new Set(openJobs().filter((j) => !isSample(j)).map(geo.areaOf).filter(Boolean))].map(areaPath);
// An area's page text.
function areaLanding(area) {
  const cityPage = geo.cityPageFor(area.city) || { name: area.city, slug: geo.citySlug(area.city) };
  const path = areaPath(area);
  const name = `Jobs in ${area.name}, ${area.city}`;
  return {
    slug: area.slug, area, cityPage, name, h1: name, title: name, city: area.cityLabel, path,
    searchHref: `/jobs?location=${encodeURIComponent(area.city)}&area=${area.slug}`,
    trail: [[`Jobs in ${cityPage.name}`, `/jobs/in/${cityPage.slug}`], [name, path]],
    description: `Jobs in ${area.name}, ${area.city}: openings close to home with the pay, shift and address on every listing, from employers our team checks. Apply in one tap on ${site.name}.`,
    intro: [
      `Open jobs in ${area.name}, ${area.city}. Working close to home saves hours of travel every week: every job here is in ${area.name} or gives an address there.`,
      `On Find Jobs, type ${area.name} in "Near" to see jobs in the areas around it too, nearest first.`,
    ],
    tips: [
      'Check the address on each listing and how you would get there at the start and end of the shift.',
      'Say on your profile which places you can work in and which shifts suit you.',
      `You never pay to get a job through ${site.name}: not for the offer, joining, training or a uniform.`,
      'You do not need Aadhaar or bank details to apply. Employers ask for joining documents only after an offer.',
    ],
    places: geo.nearbyAreas(area).slice(0, 8).map((a) => ({ label: `Jobs in ${a.name}`, href: areaPath(a), km: a.km })),
  };
}

// A city page's text: the jobs there, the common roles and nearby cities.
function cityLanding(city) {
  return {
    areas: areasWithJobs(city.name),
    slug: city.slug, name: `Jobs in ${city.name}`, h1: `Jobs in ${city.name}`, title: `Jobs in ${city.name}`, city: city.name, locations: city.locations,
    description: `Jobs in ${city.name}: office, skilled and field openings from checked employers, with salary, shift and distance on every listing. Apply in one tap on ${site.name}.`,
    intro: [
      `Open jobs in and around ${city.name}, from office and IT roles to delivery, warehouse, security, retail and factory work. Every listing is checked by our team before it goes live and shows the pay when the employer shares it.`,
      'Search near your PIN code to see the closest jobs first, apply with your saved profile in one tap, and talk to HR after you apply where the employer allows it.',
    ],
    tips: [
      'Use your PIN code on Find Jobs to see how far each job is from home.',
      'Say which shifts you can work and how far you can travel each day.',
      `You never pay to get a job through ${site.name}: not for the offer, joining, training or a uniform.`,
      'You do not need Aadhaar or bank details to apply. Employers ask for joining documents only after an offer.',
    ],
    roles: ROLE_PAGES.map((r) => ({ label: r.label, href: rolePath(r, city) })),
    nearby: geo.nearbyCities(city.name, 100).map((c) => ({ ...c, count: inCities(openJobs(), c.locations).length })),
    statePage: app.locals.stateJobsLink(city.name),
  };
}

// A state's page: the open jobs in all its cities, each city with its count.
function stateLanding(state) {
  const live = openJobs();
  const path = statePath(state);
  const name = geo.cityPageBySlug(state.slug) ? `Jobs across ${state.name} state` : `Jobs in ${state.name}`;
  return {
    slug: `state-${state.slug}`, name, h1: name, title: name, state: state.name, city: '', locations: state.cities, path,
    description: `Jobs in ${state.name}: open jobs in ${state.cities.filter((c) => c !== 'Delhi NCR').slice(0, 4).join(', ')} and more, from checked employers, with salary and shift on every listing. Apply in one tap on ${site.name}.`,
    intro: [
      `Open jobs across ${state.name}, in every city we list. Every listing is checked by our team before it goes live and shows the pay when the employer shares it.`,
      'Ready to move or travel for the right job? Compare cities by the number of openings, set a job alert for the whole state, and apply in one tap.',
    ],
    tips: [
      'Moving for a job? Ask HR about the joining date, accommodation and travel before you accept.',
      'Say which cities you can work in on your profile, and we show you jobs in all of them.',
      `You never pay to get a job through ${site.name}: not for the offer, joining, training or a uniform.`,
      'You do not need Aadhaar or bank details to apply. Employers ask for joining documents only after an offer.',
    ],
    places: geo.CITY_PAGES.filter((c) => state.cities.includes(c.name)).map((c) => ({ label: `Jobs in ${c.name}`, href: `/jobs/in/${c.slug}`, count: inCities(live, c.locations).length }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    alertHref: `/jobs?location=${encodeURIComponent(state.name)}#alerts`,
    trail: [['Jobs by state', '/jobs/states'], [name, path]],
  };
}

// A role's page, across India or in one city: the jobs its keyword search
// finds, the same role in other cities, and other roles.
function roleLanding(role, city) {
  const name = city ? `${role.label} jobs in ${city.name}` : `${role.label} jobs`;
  const where = city ? `in and around ${city.name}` : 'across India';
  return {
    slug: `role-${role.slug}${city ? `-${city.slug}` : ''}`, name, h1: city ? name : `${role.label} jobs in India`, title: city ? name : `${role.label} jobs in India`,
    role, cityPage: city || null, city: city ? city.name : '', locations: city ? city.locations : null,
    description: `${role.label} jobs ${where}: openings from checked employers with salary, shift and location on every listing. Apply in one tap on ${site.name}.`,
    intro: [
      `Open ${role.label.toLowerCase()} jobs ${where}. Every listing is checked by our team before it goes live and shows the pay when the employer shares it.`,
      'Apply with your saved profile in one tap, and talk to HR after you apply where the employer allows it.',
    ],
    tips: [
      city ? `Search near your PIN code to see the closest ${role.label.toLowerCase()} jobs first.` : 'Use your PIN code on Find Jobs to see how far each job is from home.',
      'Say which shifts you can work and how far you can travel each day.',
      `You never pay to get a job through ${site.name}: not for the offer, joining, training or a uniform.`,
      'You do not need Aadhaar or bank details to apply. Employers ask for joining documents only after an offer.',
    ],
    roles: ROLE_PAGES.filter((r) => r !== role).map((r) => ({ label: r.label, href: rolePath(r, city) })),
    // The same role in nearby cities, or in the big cities.
    places: city
      ? geo.nearbyCities(city.name).map((c) => ({ label: `${role.label} jobs in ${c.name}`, href: rolePath(role, c), km: c.km }))
      : app.locals.majorCityPages.map((c) => ({ label: `${role.label} jobs in ${c.name}`, href: rolePath(role, c) })),
    path: rolePath(role, city),
    searchHref: `/jobs?q=${encodeURIComponent(role.q)}${city ? `&location=${encodeURIComponent(city.name)}` : ''}`,
    trail: city ? [[`${role.label} jobs`, rolePath(role)], [name, rolePath(role, city)]] : [[name, rolePath(role)]],
  };
}

// A need's page, across India or in one city.
function needLanding(need, city) {
  const name = city ? `${need.name} in ${city.name}` : need.name;
  return {
    slug: `need-${need.slug}${city ? `-${city.slug}` : ''}`, name, h1: city ? name : `${need.name} in India`, title: city ? name : `${need.name} in India`,
    need, cityPage: city || null, city: city ? city.name : '', locations: city ? city.locations : null,
    description: `${name}${city ? '' : ' across India'}: openings from checked employers with salary, shift and location on every listing. Apply in one tap on ${site.name}.`,
    intro: [need.about, `Every listing is checked by our team before it goes live${city ? `, and these are in and around ${city.name}` : ''}. Apply with your saved profile in one tap, and talk to HR after you apply where the employer allows it.`],
    tips: [
      need.tip,
      'Say which shifts you can work and how far you can travel each day.',
      `You never pay to get a job through ${site.name}: not for the offer, joining, training or a uniform.`,
      'You do not need Aadhaar or bank details to apply. Employers ask for joining documents only after an offer.',
    ],
    // Other needs, in the same city where they have city pages.
    roles: NEED_PAGES.filter((x) => x !== need).map((x) => ({ label: city && !x.noCity ? `${x.name} in ${city.name}` : x.name, href: needPath(x, x.noCity ? null : city) })),
    places: need.noCity ? [] : city
      ? geo.nearbyCities(city.name).map((c) => ({ label: `${need.name} in ${c.name}`, href: needPath(need, c), km: c.km }))
      : app.locals.majorCityPages.map((c) => ({ label: `${need.name} in ${c.name}`, href: needPath(need, c) })),
    path: needPath(need, city),
    searchHref: `/jobs?${need.query}${city ? `&location=${encodeURIComponent(city.name)}` : ''}`,
    trail: city ? [[need.name, needPath(need)], [name, needPath(need, city)]] : [[name, needPath(need)]],
  };
}

// Landing pages for job seekers: a kind of work, an industry (catalog.js), a city (geo.js), a role or a need.
function jobLanding(req, res, landing, kind) {
  const live = openJobs();
  const list = (kind === 'state' ? live.filter((j) => landing.locations.includes(j.location)) : kind === 'area' ? live.filter((j) => geo.areaOf(j) === landing.area) : kind === 'role' ? roleJobs(live, landing.role, landing.cityPage) : kind === 'need' ? needJobs(live, landing.need, landing.cityPage) : kind === 'work' ? live.filter((j) => workOf(j) === landing.work) : kind === 'city' ? live.filter((j) => landing.locations.includes(j.location)) : live.filter((j) => landing.categories.includes(j.category)))
    .sort((a, b) => Number(isSample(a)) - Number(isSample(b)) || String(b.posted).localeCompare(String(a.posted)));
  const path = ['role', 'need', 'area', 'state'].includes(kind) ? landing.path : kind === 'work' ? `/jobs/${landing.slug}` : kind === 'city' ? `/jobs/in/${landing.slug}` : `/jobs/industry/${landing.slug}`;
  const { rows, pager } = paginate(list, { page: req.query.page, size: JOBS_PAGE_SIZE, query: {}, path });
  const desk = kind === 'industry' ? catalog.industryBySlug(landing.desk) : null;
  const searchHref = kind === 'state' ? `/jobs?location=${encodeURIComponent(landing.state)}` : ['role', 'need', 'area'].includes(kind) ? landing.searchHref : kind === 'work' ? `/jobs?work=${landing.work}` : kind === 'city' ? `/jobs?location=${encodeURIComponent(landing.city)}` : `/jobs?${landing.categories.map((c) => `category=${encodeURIComponent(c)}`).join('&')}`;
  const trail = [['Home', '/'], ['Jobs', '/jobs'], ...(kind === 'industry' ? [['Industries', '/categories']] : []), ...(['role', 'need', 'area', 'state'].includes(kind) ? landing.trail : [[landing.name, path]])];
  const realCount = list.filter((j) => !isSample(j)).length;
  // Role pages say what the role typically pays, with a link to its salary page.
  if (kind === 'role') {
    const pay = roleSalary(landing.role, landing.cityPage).india;
    landing.salary = pay.enough ? { ...pay, href: salaryPath(landing.role, landing.cityPage) } : null;
  }
  siteAnalytics.track('landing-view', landing.name, req);
  res.render('jobs-landing', {
    title: `${landing.title || `${landing.name} in India`}${pager.page > 1 ? ` – page ${pager.page}` : ''}`, page: 'jobs', landing, kind, results: rows, pager, openCount: list.length, desk, searchHref,
    metaDescription: landing.description, canonical: `${BASE_URL}${path}${pager.page > 1 ? `?page=${pager.page}` : ''}`,
    jsonLd: seo.jobLandingPage(landing, path, trail, BASE_URL, rows.filter((j) => !isSample(j))),
    // A page with no real openings is a thin page: kept for visitors, out of search engines.
    noindex: realCount ? false : 'follow',
  });
}
app.get('/jobs/office-professional', (req, res) => jobLanding(req, res, catalog.workPageBySlug('office-professional'), 'work'));
app.get('/jobs/skilled-technical', (req, res) => jobLanding(req, res, catalog.workPageBySlug('skilled-technical'), 'work'));
app.get('/jobs/industrial-field-service', (req, res) => jobLanding(req, res, catalog.workPageBySlug('industrial-field-service'), 'work'));
app.get('/jobs/in/:city', (req, res, next) => {
  const city = geo.cityPageBySlug(req.params.city);
  if (!city) return next();
  jobLanding(req, res, cityLanding(city), 'city');
});
// States: the list, and one state's jobs.
app.get('/jobs/states', (req, res) => {
  const live = openJobs();
  const states = STATE_PAGES.map((s) => ({ ...s, href: statePath(s), count: inCities(live, s.cities).length,
    cities: geo.CITY_PAGES.filter((c) => s.cities.includes(c.name)).map((c) => ({ name: c.name, href: `/jobs/in/${c.slug}`, count: inCities(live, c.locations).length })) }));
  res.render('job-states', {
    title: 'Jobs by state in India', page: 'jobs', states, total: states.reduce((n, s) => n + s.count, 0),
    metaDescription: `Open jobs in every Indian state we list, with the number of openings in each city. Find work in your own state or a city you can move to, on ${site.name}.`,
    canonical: `${BASE_URL}/jobs/states`, noindex: states.some((s) => s.count) ? false : 'follow',
  });
});
app.get('/jobs/state/:state', (req, res, next) => {
  const state = statePageBySlug(req.params.state);
  if (!state) return next();
  jobLanding(req, res, stateLanding(state), 'state');
});
// An area's page (/jobs/in/pune/hinjewadi): its jobs, and nearby areas.
app.get('/jobs/in/:city/:area', (req, res, next) => {
  const area = geo.areaBySlug(req.params.city, req.params.area);
  if (!area) return next();
  jobLanding(req, res, areaLanding(area), 'area');
});
app.get('/jobs/role/:role', (req, res, next) => {
  const role = rolePageBySlug(req.params.role);
  if (!role) return next();
  jobLanding(req, res, roleLanding(role), 'role');
});
app.get('/jobs/role/:role/in/:city', (req, res, next) => {
  const role = rolePageBySlug(req.params.role);
  const city = geo.cityPageBySlug(req.params.city);
  if (!role || !city) return next();
  jobLanding(req, res, roleLanding(role, city), 'role');
});
// ---------- salaries ----------
// The listings salary figures come from, and one role's figures.
const salaryPool = () => salaries.pool(jobs, { isSample: (j) => j.sample === true, isPublic: isPublicJob, today: todayIst() });
const fresherJob = (j) => search.searchJobs([j], { experience: 'fresher' }).jobs.length > 0;
const salaryPath = (role, city) => `/salaries/${role.slug}${city ? `/in/${city.slug}` : ''}`;
function roleSalary(role, city, list = salaryPool()) {
  const found = rolePayJobs(list, role, city);
  return city ? { india: salaries.summarise(found), byCity: [], freshers: salaries.summarise(found.filter(fresherJob)) } : salaries.forRole(found, { cities: geo.CITY_PAGES, fresher: fresherJob });
}
app.locals.inr = salaries.inr;
// Take-home pay calculator (salary-calc.js): works without JavaScript (a GET
// form), so a result can be shared or bookmarked. Nothing is stored.
const salaryCalc = require('./salary-calc');
app.locals.takeHomeLink = (job) => {
  const p = job && job.pay;
  if (!p || !['month', 'year'].includes(p.period) || !(p.max || p.min)) return '';
  return `/salary-calculator?amount=${p.max || p.min}&per=${p.period}`;
};
app.get('/salary-calculator', (req, res) => {
  const asked = req.query.amount !== undefined;
  const { input, errors } = salaryCalc.parse(req.query);
  const result = asked && !errors.length ? salaryCalc.compute(input) : null;
  if (result) siteAnalytics.track('salary-calculator', input.per === 'year' ? 'CTC a year' : 'Pay a month', req);
  res.render('salary-calculator', {
    title: `Salary calculator: take-home pay from CTC or monthly salary (FY ${salaryCalc.FY})`, page: 'resources', input, errors: asked ? errors : [], result, calc: salaryCalc,
    metaDescription: `Work out your in-hand salary from CTC or monthly pay: PF, ESI, professional tax and income tax under the new tax regime for FY ${salaryCalc.FY}. Free, with no sign-up.`,
    canonical: `${BASE_URL}/salary-calculator`, noindex: asked,
  });
});

app.get('/salaries', (req, res) => {
  const list = salaryPool();
  const rows = ROLE_PAGES.map((r) => ({ role: r, href: salaryPath(r), jobsHref: rolePath(r), ...salaries.summarise(rolePayJobs(list, r)) }));
  res.render('salaries', {
    title: 'Salaries in India by job', page: 'jobs', view: 'index', rows, minListings: salaries.MIN_LISTINGS,
    metaDescription: `What jobs pay in India, from the salaries employers put on real ${site.name} listings: the typical monthly pay for delivery, driver, telecaller, sales, security, nurse and more.`,
    canonical: `${BASE_URL}/salaries`, noindex: rows.some((r) => r.enough) ? false : 'follow',
  });
});
function salaryPage(req, res, role, city) {
  const list = salaryPool();
  const s = roleSalary(role, city, list);
  const name = `${role.label} salary${city ? ` in ${city.name}` : ' in India'}`;
  res.render('salaries', {
    title: name, page: 'jobs', view: 'role', role, city: city || null, s, name, minListings: salaries.MIN_LISTINGS, windowDays: salaries.WINDOW_DAYS,
    jobsHref: rolePath(role, city), salaryPath, indiaHref: salaryPath(role),
    cityLinks: city ? geo.nearbyCities(city.name).map((c) => ({ label: `${role.label} salary in ${c.name}`, href: salaryPath(role, c) })) : [],
    otherRoles: ROLE_PAGES.filter((r) => r !== role).map((r) => ({ label: `${r.label} salary`, href: salaryPath(r, city) })),
    metaDescription: s.india.enough
      ? `${name}: typically ${salaries.inr(s.india.typicalLow)} to ${salaries.inr(s.india.typicalHigh)} a month, from ${s.india.count} real ${site.name} job listings with pay.`
      : `${name}: not enough listings with pay yet. See open ${role.label.toLowerCase()} jobs on ${site.name}.`,
    canonical: `${BASE_URL}${salaryPath(role, city)}`,
    // Too few listings to say anything: kept for visitors, out of search engines.
    noindex: s.india.enough ? false : 'follow',
  });
}
app.get('/salaries/:role', (req, res, next) => {
  const role = rolePageBySlug(req.params.role);
  if (!role) return next();
  salaryPage(req, res, role, null);
});
app.get('/salaries/:role/in/:city', (req, res, next) => {
  const role = rolePageBySlug(req.params.role);
  const city = geo.cityPageBySlug(req.params.city);
  if (!role || !city) return next();
  salaryPage(req, res, role, city);
});
// Salary pages with enough listings, for the sitemap.
function salaryPagesWithData() {
  const list = salaryPool();
  const pages = ROLE_PAGES.flatMap((r) => {
    const s = roleSalary(r, null, list);
    return s.india.enough ? [salaryPath(r), ...s.byCity.map((x) => salaryPath(r, x.city))] : [];
  });
  return pages.length ? ['/salaries', ...pages] : [];
}

// ---------- interview tips ----------
// /interview-tips for any interview, /interview-tips/<role> for each role page.
const tipsPath = (role) => `/interview-tips${role ? `/${role.slug}` : ''}`;
// The role a job belongs to, for its "prepare for the interview" link (null when none fits).
const jobRole = (job) => ROLE_PAGES.find((r) => interviewTips.forRole(r.key) && roleJobs([job], r).length) || null;
app.get('/interview-tips', (req, res) => {
  res.render('interview-tips', {
    title: 'Interview tips', page: 'jobs', role: null, tips: null, general: interviewTips.GENERAL, safety: interviewTips.SAFETY,
    roles: ROLE_PAGES.filter((r) => interviewTips.forRole(r.key)).map((r) => ({ label: r.label, href: tipsPath(r) })),
    metaDescription: `How to get ready for a job interview in India: what to bring, common questions and good answers, questions to ask, walk-in and phone interviews, and staying safe. Free tips from ${site.name}.`,
    canonical: `${BASE_URL}/interview-tips`,
  });
});
app.get('/interview-tips/:role', (req, res, next) => {
  const role = rolePageBySlug(req.params.role);
  const tips = role && interviewTips.forRole(role.key);
  if (!tips) return next();
  const pay = roleSalary(role, null).india;
  res.render('interview-tips', {
    title: `${role.label} interview tips`, page: 'jobs', role, tips, general: interviewTips.GENERAL, safety: interviewTips.SAFETY,
    jobsHref: rolePath(role), salaryHref: pay.enough ? salaryPath(role) : '', pay: pay.enough ? pay : null,
    roles: ROLE_PAGES.filter((r) => r !== role && interviewTips.forRole(r.key)).map((r) => ({ label: r.label, href: tipsPath(r) })),
    metaDescription: `${role.label} interview tips: what to bring, the questions employers ask with good answers, the skills to show and what to ask them. Free from ${site.name}.`,
    canonical: `${BASE_URL}${tipsPath(role)}`,
  });
});
app.locals.tipsPath = tipsPath;

for (const need of NEED_PAGES) {
  app.get(`/jobs/${need.slug}`, (req, res) => jobLanding(req, res, needLanding(need), 'need'));
  if (need.noCity) continue;
  app.get(`/jobs/${need.slug}/in/:city`, (req, res, next) => {
    const city = geo.cityPageBySlug(req.params.city);
    if (!city) return next();
    jobLanding(req, res, needLanding(need, city), 'need');
  });
}
app.get('/jobs/industry/:slug', (req, res, next) => {
  const landing = catalog.jobIndustryBySlug(req.params.slug);
  if (!landing) return next();
  jobLanding(req, res, landing, 'industry');
});

app.get('/jobs/remote', (req, res) => res.redirect(301, '/jobs/work-from-home'));
app.get('/jobs/:id', (req, res, next) => {
  const job = findJobBySlug(jobs, req.params.id);
  if (!job) return next();
  if (job.moderation?.locked && job.moderation.state === 'removed') return res.status(410).render('thanks', { title: 'Listing removed', page: 'jobs', ok: false, message: 'This listing was removed. See open jobs for current vacancies.', noindex: true });
  if (!isPublicJob(job)) return next();
  if (!isLive(job)) return res.status(410).render('thanks', { title: 'Vacancy closed', page: 'jobs', ok: false, message: 'This role is closed. See open jobs for current vacancies.', noindex: true });
  // An old title in the address (the job was renamed) moves to the current one.
  if (req.params.id !== job.id && req.params.id !== jobPath(job).slice(6)) {
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    return res.redirect(301, jobPath(job) + qs);
  }
  // A friend's referral link (?ref=) is remembered for when this visitor applies.
  candidateAccounts.noteReferral(req, res);
  // Signed-in candidates get one-click applying with their profile.
  const account = candidateAccounts.accountForJob(req, job);
  if (account) res.set('Cache-Control', 'private, no-store');
  if (job.status === 'open') siteAnalytics.track('job-view', WORK_KINDS.find((w) => w.key === workOf(job)).label, req);
  res.render('job', jobPageLocals(req, job, { account }));
});

// What the job page shows. A preview (the employer's own job before it is
// live) looks the same but can't be applied to, reported, remembered or indexed.
function jobPageLocals(req, job, { account = null, preview = false } = {}) {
  const related = preview ? [] : similarJobs(job);
  const open = job.status === 'open';
  const verified = verifiedEmployer(job);
  return {
    preview,
    title: `${preview ? 'Preview: ' : ''}${job.title} – ${job.location}`,
    page: 'jobs',
    job,
    related,
    account,
    match: account && open && !isSample(job) ? recommendations.matchFor(account.email, job) : null,
    msg: account ? String(req.query.msg || '').slice(0, 200) : '',
    live: preview || isLive(job),
    verifiedEmployer: verified,
    trustLabels: trustHooks.labelsFor(job),
    translation: jobTranslations ? jobTranslations.publicFor(job, req.locale) : null,
    stateName: search.stateOf(job.location),
    reportReasons: REPORT_REASONS,
    quick: !resumeNeeded(job),
    whatsappApply: whatsappApplyLink(job),
    // "Getting ready for the interview?" links to the role's tips, or the general ones.
    tipsRole: open || preview ? jobRole(job) : null,
    // One-tap apply on the similar jobs for signed-in job seekers.
    oneTap: account ? candidateAccounts.oneTapFor(req) : null,
    // After applying: call or WhatsApp the hiring contact, where they share it.
    hrContact: account && account.applied && open ? hrContactFor(job) : null,
    metaDescription: `${job.title} (${job.type}, ${job.mode}) in ${job.location}${job.experience ? `, ${job.experience}` : ''}${job.salary ? `, ${job.salary}` : ''}. ${job.description}`.slice(0, 300),
    // Google requires expired postings to drop their JobPosting markup.
    // A verified employer's own job names that employer; agency jobs name Hireriv.
    jsonLd: preview ? null : open && !isSample(job) ? [seo.jobPosting(job, site, BASE_URL, { employer: verified ? { name: job.company } : null }), seo.jobBreadcrumbs(job, BASE_URL)] : seo.jobBreadcrumbs(job, BASE_URL),
    ogImage: `${BASE_URL}/og/jobs/${job.id}.png?v=${og.jobVersion(job)}`,
    canonical: BASE_URL + jobPath(job),
    ogImageAlt: `${job.title} at ${job.company}, ${job.location}`,
    noindex: preview || !open || isSample(job),
  };
}

// Open jobs like this one, for "Similar jobs" and "Apply to similar jobs":
// the same role counts most, then the same category and the same city, then
// the same kind of work; a job needs something besides the kind of work in
// common. Real jobs before samples, then the best match, then the newest.
function similarJobs(job, n = 4) {
  const role = jobRole(job);
  const city = geo.cityPageFor(job.location);
  const work = workOf(job);
  const scored = [];
  for (const j of openJobs()) {
    if (j.id === job.id) continue;
    const sameRole = role && roleJobs([j], role).length ? 3 : 0;
    const sameCategory = j.category === job.category ? 2 : 0;
    const samePlace = j.location === job.location || (city && city.locations.includes(j.location)) ? 2 : 0;
    const score = sameRole + sameCategory + samePlace + (workOf(j) === work ? 1 : 0);
    if (sameRole + sameCategory + samePlace >= 2) scored.push({ j, score });
  }
  return scored
    .sort((a, b) => Number(isSample(a.j)) - Number(isSample(b.j)) || b.score - a.score || String(b.j.posted).localeCompare(String(a.j.posted)))
    .slice(0, n).map((x) => x.j);
}

// Saved jobs live in the visitor's browser (localStorage); the page asks the
// server to render cards for the vacancies still available.
// Signed in to a job-seeker account, there is one list: the account's.
app.get('/saved', (req, res) => {
  if (res.locals.candidateSignedIn) return res.set('Cache-Control', 'no-store').redirect('/account/saved');
  res.render('saved', { title: 'Saved jobs on this device', page: 'saved', noindex: true });
});

app.get('/saved/cards', (req, res) => {
  const ids = String(req.query.ids || '').split(',').filter((id) => /^[A-Za-z0-9_-]{1,40}$/.test(id)).slice(0, 100);
  const list = ids.map((id) => jobs.find((j) => j.id === id && isLive(j))).filter(Boolean);
  res.set('X-Robots-Tag', 'noindex').render('partials/saved-cards', { list });
});

// ?service=<slug> (from a service page) pre-selects that service on the form.
app.get('/hire', (req, res) => {
  const chosen = catalog.serviceBySlug(String(req.query.service || ''));
  const desk = catalog.industryBySlug(String(req.query.desk || ''));
  res.render('hire', {
    title: 'Hire a Team', page: 'hire', hireOptions: catalog.HIRE_OPTIONS, selectedService: chosen ? chosen.hiringType : '', selectedField: chosen && chosen.field ? chosen.field : '',
    from: chosen ? `service:${chosen.slug}` : desk ? `desk:${desk.slug}` : '',
    metaDescription: `Tell ${site.name} who you need to hire: permanent, contract, bulk or executive roles. A recruiter calls you back within one working day.`,
  });
});
// The service and contact addresses from the website plan, kept as short links.
app.get('/services/recruitment', (req, res) => res.redirect(301, '/services/permanent-staffing'));
app.get('/services/staffing', (req, res) => res.redirect(301, '/services/contract-staffing'));
app.get('/services/bulk-hiring', (req, res) => res.redirect(301, '/services/bulk-rpo-hiring'));
app.get('/employers/contact', (req, res) => res.redirect(301, '/employers#enquiry'));
app.get('/hire-talent', (req, res) => res.redirect(301, '/employers'));
// "Hire <role>" pages for employers (/hire/telecaller): what the role pays on
// real listings, how many such jobs are open, job seekers who asked to be found
// (only once there are enough to mean something), what to put in the job post,
// the two ways to hire, and the enquiry form with the role filled in.
const HIRE_ROLES = {
  delivery: { noun: 'delivery executives', mention: ['Whether a two-wheeler and licence are needed, or provided', 'Fixed pay and per-order incentives, stated separately', 'Shift timing and the hub or store location', 'Fuel, phone and data allowances'] },
  driver: { noun: 'drivers', mention: ['The licence needed: LMV, commercial or heavy vehicle', 'The vehicle and the usual routes', 'Duty hours, night halts and overtime', 'Food and stay allowance on outstation trips'] },
  telecaller: { noun: 'telecallers', mention: ['The languages callers must speak', 'Inbound or outbound calling, and the targets', 'Fixed pay and incentives, stated separately', 'Shift timing and office location'] },
  sales: { noun: 'sales executives', mention: ['Field or office sales, and the area covered', 'Fixed pay, incentives and targets', 'Two-wheeler or travel allowance', 'What they will sell, and to whom'] },
  dataEntry: { noun: 'data entry operators', mention: ['Typing speed and the software used (Excel, Tally, your own system)', 'Work from office or from home', 'Shift timing', 'The languages they type in'] },
  warehouse: { noun: 'warehouse staff', mention: ['Picking, packing, loading or inventory work', 'Shift timing and overtime pay', 'PF and ESI', 'Transport, canteen or stay'] },
  security: { noun: 'security guards', mention: ['Duty hours (8 or 12) and the weekly off', 'Uniform provided free (never charged to the guard)', 'PF and ESI', 'Site location and night duty'] },
  electrician: { noun: 'electricians', mention: ['ITI or wireman licence needed', 'Domestic, industrial or panel work', 'Tools provided', 'Site location and travel'] },
  cook: { noun: 'cooks', mention: ['The cuisine: North Indian, South Indian, Chinese or continental', 'Restaurant, hotel, canteen or home', 'Food and stay', 'Duty hours and the weekly off'] },
  accountant: { noun: 'accountants', mention: ['Tally, GST, TDS and payroll work', 'Qualification (B.Com, M.Com, CA Inter) and years of experience', 'Office location', 'Fixed monthly pay'] },
  nurse: { noun: 'nurses', mention: ['GNM, ANM or B.Sc Nursing, and registration', 'Ward, ICU, OT or home care', 'Shift rotation and night duty', 'Stay or transport'] },
  developer: { noun: 'software developers', mention: ['The tech stack and years of experience', 'Office, hybrid or remote', 'CTC range', 'How long a notice period you can wait for'] },
};
const MIN_SEEKERS_SHOWN = 10;
const hireRolePath = (role) => `/hire/${role.slug}`;
const hireRoleOf = (role) => ({ ...role, ...HIRE_ROLES[role.key], href: hireRolePath(role) });
app.locals.hireRoles = ROLE_PAGES.map(hireRoleOf);
// Job seekers who chose to be found by employers and want this kind of work.
function seekersFor(role) {
  const q = role.q.toLowerCase();
  return readSubmissions('candidates').filter((c) => c.privacy && c.privacy.discoverable && c.profile
    && [c.profile.preferences && c.profile.preferences.roles, ...(c.profile.skills || []), c.profile.headline].some((v) => String(v || '').toLowerCase().includes(q))).length;
}
app.get('/hire/:role', (req, res, next) => {
  const base = rolePageBySlug(req.params.role);
  if (!base) return next();
  const role = hireRoleOf(base);
  const pay = roleSalary(base);
  const open = roleJobs(openJobs().filter((j) => !isSample(j)), base).length;
  const seekers = seekersFor(base);
  const Noun = role.noun[0].toUpperCase() + role.noun.slice(1);
  res.render('hire-role', {
    title: `Hire ${Noun} in India: Post a Job or Get a Shortlist`, page: 'employers', role, Noun,
    pay: pay.india.enough ? pay.india : null, byCity: (pay.byCity || []).filter((c) => c.enough).slice(0, 6), salaryHref: salaryPath(base),
    open, jobsHref: rolePath(base), seekers: seekers >= MIN_SEEKERS_SHOWN ? seekers : 0,
    otherRoles: app.locals.hireRoles.filter((r) => r.slug !== role.slug), cities: recruitCities(),
    enquiryFrom: `role:${role.slug}`, enquiryRoles: `${Noun}: `, industries: EMPLOYER_INDUSTRIES,
    metaDescription: `Hire ${role.noun} in India with ${site.name}: post a job and get applications and calls from ${role.noun}, or let our recruiters shortlist for you.${pay.india.enough ? ` Typical pay ${salaries.inr(pay.india.typicalLow)} – ${salaries.inr(pay.india.typicalHigh)} a month.` : ''}`,
    canonical: `${BASE_URL}${hireRolePath(role)}`,
    jsonLd: { '@context': 'https://schema.org', '@type': 'Service', serviceType: 'Recruitment', name: `Hire ${role.noun}`, url: `${BASE_URL}${hireRolePath(role)}`, areaServed: { '@type': 'Country', name: 'India' }, provider: { '@type': 'Organization', name: site.name, url: BASE_URL } },
  });
});

// "Recruitment agency in <city>": only for cities chosen in Settings, with the
// city's real open jobs, the roles being hired, its localities and the form.
app.get('/recruitment-agency/:city', (req, res, next) => {
  const city = recruitCities().find((c) => c.slug === req.params.city);
  if (!city) return next();
  const local = openJobs().filter((j) => !isSample(j) && city.locations.includes(j.location)).sort((a, b) => String(b.posted).localeCompare(String(a.posted)));
  const roles = Object.entries(local.reduce((m, j) => { m[j.category] = (m[j.category] || 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const office = app.locals.realContact(site).address && city.locations.some((n) => app.locals.realContact(site).address.toLowerCase().includes(n.toLowerCase())) ? app.locals.realContact(site).address : '';
  res.render('recruitment-city', {
    title: `Recruitment Agency in ${city.name}: Staffing & Hiring Services`, page: 'employers', city, local: local.slice(0, 6), localCount: local.length, roles,
    areas: geo.areasOf(city.name).slice(0, 18), office, services: catalog.PRIORITY_SERVICES, industries: EMPLOYER_INDUSTRIES,
    otherCities: recruitCities().filter((c) => c.slug !== city.slug), enquiryFrom: `city:${city.slug}`, enquiryCity: city.name,
    metaDescription: `Recruitment and staffing for businesses in ${city.name}: permanent hiring, contract staffing and bulk recruitment by ${site.name}. ${local.length ? `${local.length} open job${local.length === 1 ? '' : 's'} in ${city.name} now. ` : ''}Request a callback.`,
    jsonLd: { '@context': 'https://schema.org', '@type': 'Service', serviceType: 'Recruitment and staffing', name: `Recruitment in ${city.name}`, url: `${BASE_URL}/recruitment-agency/${city.slug}`, areaServed: { '@type': 'City', name: city.name }, provider: { '@type': 'Organization', name: site.name, url: BASE_URL } },
  });
});

// The job seekers' landing page: search, how it works, safety and the resume form.
app.get('/job-seekers', (req, res) => {
  res.render('job-seekers', {
    title: 'Jobs for Job Seekers: Search, Apply and Send Your Resume', page: 'job-seekers', jobLocations: jobLocations(),
    workPages: catalog.WORK_PAGES, safety: interviewTips.SAFETY,
    metaDescription: `Find the right job, faster. Search jobs across India, apply in one tap, get job alerts and send your resume to ${site.name}. Free for job seekers.`,
  });
});
app.get('/jobseekers', (req, res) => res.redirect(301, '/job-seekers'));
app.get('/for-job-seekers', (req, res) => res.redirect(301, '/job-seekers'));
// The Employers / Hire Talent page: services, how it works and the enquiry form.
app.get('/employers', (req, res) => {
  res.render('employers', {
    title: 'Hire Talent: Recruitment & Staffing for Employers', page: 'employers', industries: EMPLOYER_INDUSTRIES,
    services: ['permanent-staffing', 'contract-staffing', 'bulk-rpo-hiring', 'executive-search'].map(catalog.serviceBySlug),
    metaDescription: `Hire the right talent, faster. ${site.name} by Raigozen offers permanent hiring, contract staffing, bulk recruitment and executive search across India. Request a callback.`,
  });
});

// ---------- services and industry desks (content in catalog.js) ----------
const guaranteeDays = () => (site.billing && Number.isInteger(site.billing.guaranteeDays) ? site.billing.guaranteeDays : placements.BILLING_DEFAULTS.guaranteeDays);
app.get('/services', (req, res) =>
  res.render('services', { title: 'Recruitment & Staffing Services', page: 'services', services: catalog.SERVICES, mainServices: catalog.PRIORITY_SERVICES, industries: catalog.INDUSTRIES, metaDescription: `${site.name} services: IT recruitment, non-IT recruitment, bulk hiring and contract staffing, plus permanent staffing, executive search, background verification and corporate training.` })
);
app.get('/services/:slug', (req, res, next) => {
  const service = catalog.serviceBySlug(req.params.slug);
  if (!service) return next();
  siteAnalytics.track('service-view', service.name, req);
  res.render('service', {
    title: service.name, page: 'services', service, industries: catalog.INDUSTRIES, others: catalog.PRIORITY_SERVICES.filter((s) => s !== service).concat(catalog.SERVICES.filter((s) => !s.priority)).slice(0, 3),
    guaranteeDays: guaranteeDays(), metaDescription: `${service.name} from ${site.name}: ${service.card}`, jsonLd: seo.servicePage(service, site, BASE_URL),
  });
});
app.get('/industries', (req, res) => {
  const open = openJobs();
  const openCounts = Object.fromEntries(catalog.INDUSTRIES.map((i) => [i.name, open.filter((j) => catalog.deskCategories(i).includes(j.category)).length]));
  const desks = new Set(catalog.INDUSTRIES.flatMap(catalog.deskCategories));
  res.render('industries', {
    title: 'Industries', page: 'industries', industries: catalog.INDUSTRIES, openCounts, otherCategories: jobCategories().filter((c) => !desks.has(c)),
    metaDescription: `Specialist recruitment desks at ${site.name}: ${catalog.INDUSTRIES.map((i) => i.name).join(', ')}.`,
  });
});
app.get('/industries/:slug', (req, res, next) => {
  const industry = catalog.industryBySlug(req.params.slug);
  if (!industry) return next();
  const cats = catalog.deskCategories(industry);
  const open = openJobs().filter((j) => cats.includes(j.category));
  const forSeekers = catalog.JOB_INDUSTRIES.find((x) => x.desk === industry.slug);
  siteAnalytics.track('industry-view', industry.name, req);
  res.render('industry', {
    title: `${industry.name} Recruitment`, page: 'industries', industry, jobs: open.slice(0, 6), openCount: open.length,
    jobsHref: forSeekers ? `/jobs/industry/${forSeekers.slug}` : `/jobs?${cats.map((c) => `category=${encodeURIComponent(c)}`).join('&')}`,
    related: industry.services.map(catalog.serviceBySlug).filter(Boolean), metaDescription: `${industry.name} recruitment by ${site.name}. ${industry.text}`, jsonLd: seo.industryPage(industry, BASE_URL),
  });
});
app.get('/about', (req, res) => res.render('about', { title: 'About Us', page: 'about', metaDescription: `About ${site.name} by Raigozen: a recruitment and staffing service for IT and non-IT hiring across India, operated by ${(site.company && site.company.operator) || 'Raigozen Private Limited'}.` }));
// Plain-language help with the words on job listings, and the accessibility
// statement (both in every interface language).
app.get('/help/job-terms', (req, res) => res.render('help-terms', { title: 'Job words explained', page: 'help', metaDescription: `What CTC, LPA, in-hand salary, PF, notice period, shifts and other words on job listings mean, explained simply by ${site.name}.` }));
const ACCESSIBILITY_REVIEWED = '2026-10-25';
app.get('/accessibility', (req, res) => res.render('accessibility', { title: 'Accessibility', page: 'help', reviewedOn: ACCESSIBILITY_REVIEWED, metaDescription: `How ${site.name} works with keyboards, screen readers, voice input, larger text and in Hindi, what is still being improved, and how to tell us about a problem.` }));
app.get('/contact', (req, res) => res.render('contact', { title: 'Contact Us', page: 'contact', metaDescription: `Contact ${site.name} by phone, WhatsApp or email: questions about jobs, applications, hiring or staffing.` }));
// Bump LEGAL_UPDATED whenever the wording of either page changes.
const LEGAL_UPDATED = '2026-11-03';
app.get('/privacy', (req, res) => res.render('privacy', { title: 'Privacy Policy', page: 'legal', updated: LEGAL_UPDATED, policyVersion: privacyModule.POLICY_VERSION, purposes: privacyModule.PURPOSES, metaDescription: `How ${site.name} collects, uses and protects the personal data of candidates, clients and visitors.` }));
app.get('/job-posting-policy', (req, res) => res.render('job-posting-policy', { title: 'Job posting rules', page: 'legal', updated: LEGAL_UPDATED, metaDescription: `What employers may and may not post on ${site.name}: real vacancies, honest pay, no fees from candidates.` }));
// The company profile: a web page and the same content as a PDF to download.
const companyProfile = require('./company-profile');
const profileDeps = () => ({ companyOf: app.locals.companyOf, realContact: app.locals.realContact, billing: placements.billingOf(site), priceOf: app.locals.priceOf, pricedServices: app.locals.pricedServices, baseUrl: BASE_URL });
app.get('/company-profile', (req, res) => res.render('company-profile', {
  title: 'Company profile', page: 'employers', profileSections: companyProfile.sections(site, profileDeps()), today: todayIst(),
  metaDescription: `${site.name} company profile: who we are, our recruitment and staffing services, how we work, commercial terms and contact details. Download the PDF.`,
}));
app.get('/company-profile.pdf', (req, res) => {
  const { pdf } = companyProfile.buildPdf(site, profileDeps());
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${site.name.replace(/[^A-Za-z0-9]+/g, '-')}-company-profile.pdf"`, 'Cache-Control': 'no-cache' });
  siteAnalytics.track('company-profile-download', 'PDF', req);
  res.send(pdf);
});
// Standard terms for employers: engagement, timelines, replacement, payment, refunds.
app.get('/service-terms', (req, res) => res.render('service-terms', { title: 'Service terms: replacement, payment and refund policy', page: 'legal', updated: LEGAL_UPDATED, billing: placements.billingOf(site), serviceTerms: site.serviceTerms || {}, metaDescription: `How ${site.name} recruitment engagements work: timelines, replacement policy, payment terms, refunds and cancellation.` }));
app.get('/refund-policy', (req, res) => res.redirect(301, '/service-terms#refunds'));
app.get('/cancellation-policy', (req, res) => res.redirect(301, '/service-terms#refunds'));
app.get('/replacement-policy', (req, res) => res.redirect(301, '/service-terms#replacement'));
app.get('/terms', (req, res) => res.render('terms', { title: 'Terms of Use', page: 'legal', updated: LEGAL_UPDATED, metaDescription: `The terms for using the ${site.name} website as a job seeker or employer.` }));
app.get('/blog', (req, res) => res.render('blog', { title: 'Career Resources', page: 'blog', posts: livePosts(), metaDescription: `Career and hiring advice from ${site.name}: resumes, interviews, salaries and building teams in India.` }));
app.get('/blog/:slug', (req, res, next) => {
  const post = livePosts().find((p) => p.slug === req.params.slug);
  if (!post) return next();
  res.render('post', { title: post.title, page: 'blog', post, more: livePosts().filter((p) => p !== post).slice(0, 2), metaDescription: post.excerpt, jsonLd: seo.article(post, site, BASE_URL) });
});

// ---------- form endpoints ----------
// Saves an application, or updates this person's earlier one for the same job
// instead of creating a second candidate. People are matched by email or
// normalized phone number. Someone who withdrew and comes
// back gets a fresh application.
const APPLICATION_FIELDS = ['name', 'email', 'phone', 'skills', 'experience', 'location', 'noticePeriod', 'linkedin', 'message'];
// `announce` sends the candidate's confirmation and the team's copy (forms the
// candidate filled in themselves); the people working on a job always hear.
async function saveApplication(data, file, job, extra = {}, { announce = false } = {}) {
  // Keep the resume text for searching, and its skills for matching. If the
  // candidate left "Key skills" empty, the skills found in the resume fill it.
  const resumeText = file ? await resumes.extractText(file.path, file.originalname) : '';
  const found = resumes.analyze(resumeText, allJobSkills());
  if (!data.skills && found.skills.length) data.skills = found.skills.join(', ');
  if (announce && job && (!isLive(job) || jobWithId(job.id) !== job)) {
    if (file) fs.unlink(file.path, () => {});
    throw Object.assign(new Error('This job is no longer accepting applications.'), { code: 'JOB_UNAVAILABLE' });
  }
  const jobId = job ? job.id : data.jobId || 'general';
  const email = String(data.email || '').toLowerCase();
  const tel = phoneKey(data.phone);
  let oldResume;
  let result;
  try {
    result = db.transaction(() => {
      const existing = readSubmissions('applications').filter((a) => !a.withdrawnAt && !a.duplicateOf && (a.jobId || 'general') === jobId);
      const byEmail = email && existing.find((a) => String(a.email || '').toLowerCase() === email);
      // General submissions also back account registration, where distinct
      // email accounts can share a phone number.
      const byPhone = tel && existing.find((a) => (job || !email || !a.email) && phoneKey(a.phone) === tel);
      const prev = byEmail || byPhone;
      if (prev) {
        // A duplicate with conflicting contact details cannot overwrite the original.
        if (extra.oneClick || (prev.email && !byEmail) || (byEmail && byPhone && byEmail !== byPhone)) return { app: prev, updated: true, duplicate: true };
        for (const k of APPLICATION_FIELDS) if (data[k]) prev[k] = data[k];
        if (data.screening) prev.screening = data.screening;
        if (file) {
          oldResume = prev.resume;
          Object.assign(prev, { resume: file.filename, resumeText, resumeSkills: found.skills });
        }
        const now = new Date().toISOString();
        Object.assign(prev, { updatedAt: now, reapplied: [...(prev.reapplied || []), now].slice(-20) });
        db.update('applications', prev);
        if (announce) events.applicationSubmitted(prev, job, { updated: true });
        return { app: prev, updated: true };
      }
      const record = { ...data, jobId, jobTitle: job ? job.title : 'General application', resume: file ? file.filename : '', resumeText, resumeSkills: found.skills, status: 'New', notes: '', ...extra };
      const saved = saveSubmission('applications', record);
      if (announce) events.applicationSubmitted(saved, job);
      if (job) events.newApplication(saved, job, (skillMatch(saved, job) || {}).score);
      return { app: saved, updated: false };
    });
  } catch (err) {
    if (file) fs.unlink(file.path, () => {});
    throw err;
  }
  if (file && result.duplicate) fs.unlink(file.path, () => {});
  if (oldResume) fs.unlink(path.join(UPLOADS_DIR, path.basename(oldResume)), () => {});
  return result;
}

app.post('/api/apply', limit('apply', 6), (req, res) => {
  upload.single('resume')(req, res, (err) => {
    if (!err && isBot(req.body)) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return respond(req, res, [], 'Thanks! Your application is in.');
    }
    if (err) return respond(req, res, [err.code === 'LIMIT_FILE_SIZE' ? 'Resume must be under 5 MB' : err.message]);
    const data = clean(req.body, ['jobId', ...APPLICATION_FIELDS, 'source']);
    data.source = reportsModule.cleanSource(data.source);
    const job = jobs.find((j) => j.id === data.jobId);
    // Quick applications (skilled and field jobs): a name and phone number are enough.
    const quick = !resumeNeeded(job);
    const errors = validate(data, quick ? ['name', 'phone'] : ['name', 'email', 'phone']);
    if (!req.file && !quick) errors.push('resume is required');
    const asked = screening.answersFrom(job, req.body);
    errors.push(...asked.errors);
    if (asked.answers.length) data.screening = asked.answers;
    if ((job && !isLive(job)) || (!job && data.jobId && data.jobId !== 'general')) errors.push('this job is no longer accepting applications');
    if (errors.length) {
      if (req.file) fs.unlink(req.file.path, () => {});
      siteAnalytics.track('form-rejected', 'Application', req);
      return respond(req, res, errors);
    }
    resumeCheck.vet(req.file).then((bad) => {
      if (bad) return respond(req, res, [bad]);
      return saveApplication(data, req.file, job, job ? candidateAccounts.referralFor(req, data.email, data.phone) : {}, { announce: true }).then(({ updated, duplicate }) => {
      if (!updated) siteAnalytics.track('application-submitted', job ? WORK_KINDS.find((w) => w.key === workOf(job)).label : 'General application', req);
      siteAnalytics.track('application-language', req.locale, req);
      const first = data.name.split(' ')[0];
      // English stays as before; other languages use the locale's messages.
      const said = (key, en, vars) => (req.locale === i18n.DEFAULT ? en : req.t.t(key, vars));
      if (duplicate) return respond(req, res, [], "You've already applied for this job.");
      if (updated) return respond(req, res, [], said('messages.applyUpdated', `Thanks ${first}! You'd already applied for this job, so we've updated your application with your new details.`, { first }));
      respond(req, res, [], data.email
        ? said('messages.applyEmail', `Thanks ${first}! Your application is in. A recruiter will contact you within 2 working days.`, { first })
        : said('messages.applyPhone', `Thanks ${first}! Your application is in. A recruiter will call you on ${data.phone} within 2 working days.`, { first, phone: data.phone }));
      });
    }).catch((e) => {
      if (e.code === 'JOB_UNAVAILABLE') return respond(req, res, [e.message]);
      console.error(e);
      respond(req, res, ['Could not save your application. Please try again.']);
    });
  });
});

const allJobSkills = () => [...new Set(jobs.flatMap((j) => j.skills || []))];

// Read a resume as soon as it's picked on the apply form and send back what we
// found, so the form can fill in empty fields. Nothing is stored.
const peekUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ['.pdf', '.docx'].includes(path.extname(file.originalname).toLowerCase())),
});
app.post('/api/resume-parse', limit('resume-parse', 20), (req, res) => {
  peekUpload.single('resume')(req, res, async (err) => {
    if (err || !req.file) return res.json({ ok: false, message: err && err.code === 'LIMIT_FILE_SIZE' ? 'Resume must be under 5 MB' : "We couldn't read this file, so please fill in the form yourself." });
    const text = await resumes.extractText(req.file.buffer, req.file.originalname);
    if (!text) return res.json({ ok: false, message: "We couldn't read text from this file (it may be a scan), so please fill in the form yourself." });
    const f = resumes.analyze(text, allJobSkills());
    res.json({ ok: true, fields: { name: f.name, email: f.email, phone: f.phone, linkedin: f.linkedin, experience: f.experience, skills: f.skills.join(', ') } });
  });
});

// An employer's inquiry from the "Hire with us" form or POST
// /api/public/employer-inquiries: kept, emailed to the team and added to the
// sales CRM (a repeat from the same person goes to their existing lead).
const INQUIRY_THANKS = 'Thank you! We have received your requirement and sent a confirmation to your email. A recruiter will call you within one working day to understand your hiring needs.';
// Enquiries still "New" after one working day (Monday to Saturday, India time) are overdue.
function workingDaysSince(iso, now = Date.now()) {
  let days = 0;
  for (let t = new Date(iso).getTime() + DAY_MS; t <= now; t += DAY_MS) if (new Date(t + 5.5 * 3600000).getUTCDay() !== 0) days++;
  return days;
}
const hireOverdue = (h) => (h.followUp || 'New') === 'New' && workingDaysSince(h.createdAt) >= 1;
app.locals.hireOverdue = hireOverdue;
// The statuses before Step 123, mapped once to the new ones.
if (!db.metaGet('upgraded:hire-follow-ups-v2')) {
  const old = { 'Quote sent': 'Requirement received', 'In progress': 'Candidates shared', Hired: 'Closed', 'Not proceeding': 'Closed' };
  const list = db.all('hire-requests');
  let n = 0;
  for (const h of list) if (old[h.followUp]) { h.followUp = old[h.followUp]; n++; }
  if (n) db.replaceAll('hire-requests', list);
  db.metaSet('upgraded:hire-follow-ups-v2', new Date().toISOString());
}
const HIRE_FIELDS = ['IT', 'Non-IT', 'Both'];
// The Employers page's industry list: the specialist desks, plus "Other".
const EMPLOYER_INDUSTRIES = [...catalog.INDUSTRIES.map((i) => i.name), 'Other'];
// A job description sent with a hiring request: PDF or Word, up to 5 MB.
const jdUpload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS_DIR,
    filename: (req, file, cb) => cb(null, `jd-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = ['.pdf', '.doc', '.docx'].includes(path.extname(file.originalname).toLowerCase());
    cb(ok ? null : new Error('The job description must be a PDF, DOC or DOCX file'), ok);
  },
});

function employerInquiry(req, body, file) {
  const data = clean({ ...body, website: body.companySite }, ['company', 'website', 'name', 'email', 'phone', 'industry', 'field', 'department', 'roles', 'headcount', 'hiringType', 'budget', 'deadline', 'location', 'timeline', 'message']);
  const errors = validate(data, ['company', 'name', 'email', 'phone', 'roles']);
  if (data.hiringType && !catalog.HIRE_OPTIONS.includes(data.hiringType)) errors.push('hiringType is not one we offer');
  if (data.field && !HIRE_FIELDS.includes(data.field)) errors.push('field must be IT, Non-IT or both');
  if (data.industry && !EMPLOYER_INDUSTRIES.includes(data.industry)) errors.push('industry is not one on the list');
  // Forms with a consent box (the Employers page) must have it ticked.
  if (body.consentAsked === '1' && body.consent !== '1') errors.push('please agree to be contacted about your enquiry (consent)');
  if (data.website) {
    const url = /^https?:\/\//i.test(data.website) ? data.website : `https://${data.website}`;
    if (!/^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/[^\s"'<>]*)?$/i.test(url)) errors.push('website should look like www.yourcompany.com');
    else data.website = url.slice(0, 200);
  }
  if (data.deadline && !(/^\d{4}-\d{2}-\d{2}$/.test(data.deadline) && !Number.isNaN(Date.parse(data.deadline)))) errors.push('deadline must be a date');
  for (const k of ['department', 'budget', 'location']) data[k] = data[k].slice(0, 120);
  // Where the employer came from (utm_source or the referring site) and the campaign.
  data.source = reportsModule.cleanSource(body.source);
  data.campaign = String(body.campaign || '').replace(/[^\w .:/-]/g, '').trim().slice(0, 60);
  for (const k of Object.keys(data)) if (!data[k]) delete data[k];
  if (errors.length) { siteAnalytics.track('form-rejected', 'Employer inquiry', req); return errors; }
  const from = String(body.from || '');
  const service = /^service:/.test(from) && catalog.serviceBySlug(from.slice(8));
  const desk = /^desk:/.test(from) && catalog.industryBySlug(from.slice(5));
  const cityPage = /^city:/.test(from) && recruitCities().find((c) => c.slug === from.slice(5));
  const hireRole = /^role:/.test(from) && app.locals.hireRoles.find((r) => r.slug === from.slice(5));
  const page = hireRole ? `Hire page: ${hireRole.noun}` : cityPage ? `City page: ${cityPage.name}` : service ? `service page: ${service.name}` : desk ? `industry page: ${desk.name}` : from === 'home' ? 'homepage' : from === 'employers' ? 'Employers page' : from === 'contact' ? 'Contact page' : '';
  const entry = saveSubmission('hire-requests', { ...data, ...(page ? { fromPage: page } : {}), ...(body.consent === '1' ? { consentAt: new Date().toISOString() } : {}), ...(file ? { jd: file.filename, jdName: path.basename(file.originalname).slice(0, 120) } : {}), followUp: 'New' });
  mailer.hireRequestReceived(entry);
  mailer.hireRequestAcknowledged(entry);
  events.staffingRequest(entry);
  const via = data.source ? `, via ${reportsModule.sourceName(data.source)}${data.campaign ? ` (${data.campaign})` : ''}` : '';
  leadCapture.capture('Website inquiry', data, { sourceRef: entry.id, sourceDetail: `Hire with us form${page ? `, ${page}` : ''}${via}` });
  siteAnalytics.track('employer-inquiry', hireRole ? `Hire: ${hireRole.noun}` : cityPage ? `City: ${cityPage.name}` : service ? service.name : desk ? desk.name : from === 'home' ? 'Homepage' : from === 'employers' ? 'Employers page' : from === 'contact' ? 'Contact page' : data.hiringType || 'Hire page', req);
  return [];
}
app.post('/api/hire', limit('hire', 5), (req, res) => {
  jdUpload.single('jd')(req, res, async (err) => {
    const drop = () => { if (req.file) fs.unlink(req.file.path, () => {}); };
    if (!err && isBot(req.body)) { drop(); return respond(req, res, [], 'Thank you! Our client partner will be in touch.'); }
    if (err) { drop(); return respond(req, res, [err.code === 'LIMIT_FILE_SIZE' ? 'The job description must be under 5 MB' : err.message]); }
    const bad = await resumeCheck.vet(req.file, { what: 'job description' });
    if (bad) return respond(req, res, [bad]);
    const errors = employerInquiry(req, req.body || {}, req.file);
    if (errors.length) drop();
    respond(req, res, errors, INQUIRY_THANKS);
  });
});
app.post('/api/public/employer-inquiries', limit('hire', 5), sameOrigin, (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (isBot(body)) return res.status(202).json({ ok: true, message: INQUIRY_THANKS });
  const errors = employerInquiry(req, body);
  if (errors.length) return res.status(400).json({ ok: false, errors });
  res.status(202).json({ ok: true, message: INQUIRY_THANKS });
});

const CONTACT_SUBJECTS = ['I want to hire', "I'm looking for a job", 'Partnership', 'Other'];
const SUPPORT_STATUSES = ['Open', 'In progress', 'Resolved'];
app.post('/api/contact', limit('contact', 5), (req, res) => {
  if (isBot(req.body)) return respond(req, res, [], "Thanks for reaching out. We'll get back to you shortly.");
  const data = clean(req.body, ['name', 'email', 'phone', 'subject', 'message']);
  // Employers writing in go to Hire requests (owner, status, reminders, CRM).
  if (data.subject === 'I want to hire') {
    const body = req.body || {};
    const missing = [!String(body.company || '').trim() && 'your company name', !data.phone && 'a phone number'].filter(Boolean);
    if (missing.length) return respond(req, res, [`Please add ${missing.join(' and ')} so our team can call you about hiring`]);
    const errors = employerInquiry(req, { company: body.company, name: data.name, email: data.email, phone: data.phone, roles: data.message, from: 'contact', source: body.source });
    return respond(req, res, errors, INQUIRY_THANKS);
  }
  const errors = validate(data, ['name', 'email', 'message']);
  if (data.subject && !CONTACT_SUBJECTS.includes(data.subject)) errors.push('please choose a subject from the list');
  if (!errors.length) mailer.contactReceived(saveSubmission('contacts', data));
  respond(req, res, errors, "Thanks for reaching out. We'll get back to you shortly.");
});

// ---------- public jobs API ----------
// Published, open jobs that are still within their application period. Sample
// listings are left out. Same filters and order as the Find Jobs page.
const API_MAX_LIMIT = 50;
// A job's employer is verified when it's linked to an active client account
// (their company and contact checked by the team when the client was added).
function verifiedEmployer(job) {
  const c = job.employerId && db.where('employers', 'id', job.employerId, { limit: 1 })[0];
  return employers.isApproved(c);
}
const publicJob = (j) => ({
  id: j.id,
  title: j.title,
  company: j.company,
  verifiedEmployer: verifiedEmployer(j),
  location: { city: j.location === 'Remote' ? null : j.location, state: search.stateOf(j.location) || null, country: 'IN', workArrangement: j.mode },
  category: j.category,
  kindOfWork: workOf(j),
  employmentType: j.type,
  experience: j.experience || null,
  pay: j.pay ? { ...j.pay } : null,
  payText: j.salary || null,
  skills: j.skills || [],
  description: j.description,
  responsibilities: j.responsibilities || [],
  qualifications: j.qualifications || [],
  education: j.education || null,
  schedule: j.schedule || null,
  shift: j.shift || null,
  hours: j.hours || null,
  openings: j.openings || null,
  workplaceAddress: j.address || null,
  walkIn: Boolean(j.walkIn),
  walkInDetails: j.walkIn ? { from: j.walkInFrom || null, to: j.walkInTo || null, time: j.walkInTime || null, contact: j.walkInContact || null, open: jobNeeds.walkInOpen(j, todayIst()) } : null,
  area: geo.areaLabel(j) || null,
  englishNeeded: j.english || null,
  minEducation: jobNeeds.educationOf(j) || null,
  perks: jobNeeds.perksOf(j),
  needsToHave: jobNeeds.itemsOf(j),
  eligibility: j.eligibility || [],
  benefits: j.benefits || [],
  immediateJoining: jobNeeds.startsNow(j),
  // 'day' or '3days' when the hiring team usually opens applications that fast, else null.
  hiringTeamResponds: (j.status === 'open' && j.sample !== true && responseTime.labelFor(j, db.snapshot('applications'), jobWithId)) || null,
  requirements: { licences: j.mustHave || [], startsImmediately: jobNeeds.startsNow(j), physical: j.physical || null },
  postedAt: j.posted,
  closesOn: j.closesOn || null,
  quickApply: !resumeNeeded(j),
  screeningQuestions: screening.publicQuestions(j),
  url: `${BASE_URL}${jobPath(j)}`,
});

// Also answers GET /api/public/jobs.
async function jobsApi(req, res) {
  const { filters: f, errors } = jobFilters(req.query);
  const int = (k, def, max) => {
    const v = req.query[k];
    if (v === undefined || v === '') return def;
    if (!/^\d{1,4}$/.test(String(v)) || Number(v) < 1 || Number(v) > max) { errors.push(`${k} must be a whole number from 1 to ${max}`); return def; }
    return Number(v);
  };
  const page = int('page', 1, 1000);
  const size = int('limit', JOBS_PAGE_SIZE, API_MAX_LIMIT);
  if (errors.length) return res.status(400).json({ ok: false, errors });
  const send = (total, sort, list, corrected) => res.set('Cache-Control', 'no-cache').json({
    ok: true, total, page, limit: size, pages: Math.max(1, Math.ceil(total / size)), sort, ...(corrected ? { correctedQuery: corrected } : {}), jobs: list.map(publicJob),
  });
  // Postgres when it's connected and up to date; the same search in memory otherwise.
  const viaPg = async (filters) => {
    if (!(pg && pg.usable()) || filters.english || filters.walkin || filters.joining || filters.replies || filters.education || (filters.perks || []).length || (filters.without || []).length || (filters.needs || []).length || filters.area) return null;
    try {
      await pg.flush();
      const version = jobsVersion;
      const day = todayIst();
      const hiddenIds = jobs.filter((j) => j.status === 'open' && !isPublicJob(j)).map((j) => j.id);
      const found = pg.usable() && (await pg.search(filters, { page, size, hiddenIds }));
      if (!found || version !== jobsVersion || day !== todayIst()) return null;
      const byId = new Map(jobs.map((j) => [j.id, j]));
      return { total: found.total, sort: found.sort, list: found.ids.map((id) => byId.get(id)).filter((j) => j && isLive(j)) };
    } catch (err) {
      console.error(`Postgres search failed, used the built-in search: ${err.message}`);
      return null;
    }
  };
  const inMemory = (filters) => {
    const found = findJobs(openJobs(), filters);
    return { total: found.jobs.length, sort: found.sort, list: found.jobs.slice((page - 1) * size, page * size) };
  };
  const run = async (filters) => (await viaPg(filters)) || inMemory(filters);
  let r = await run(f);
  let corrected = null;
  if (!r.total) {
    const better = correctedFilters(openJobs(), f);
    const retry = better && (await run(better));
    if (retry && retry.total) { r = retry; corrected = better.q; }
  }
  send(r.total, r.sort, r.list, corrected);
}
app.get('/api/jobs', limit('job-search', 120, 60 * 1000), (req, res) => jobsApi(req, res));
// Suggestions while typing in a job search box (suggest.js): public listing
// words only, so the answer can be cached briefly and is the same for everyone.
app.get('/api/suggest', limit('job-suggest', 240, 60 * 1000), (req, res) => {
  const pool = fromJobs('suggest', () => suggest.buildPool({ jobs: openJobs().filter((j) => !isSample(j)), cities: jobLocations(), categories: jobCategories() }));
  const items = suggest.suggestions(String(req.query.q || ''), { pool, translate: (q) => i18n.searchTerms(q) });
  res.set('Cache-Control', 'public, no-cache').json({ items });
});

// ---------- public website API (/api/public/*) ----------
// The same data the public pages show; never applications, candidates,
// clients' private details or anything behind a sign-in.
app.get('/api/public/jobs', limit('job-search', 120, 60 * 1000), (req, res) => jobsApi(req, res));
app.get('/api/public/jobs/:slug', limit('job-search', 120, 60 * 1000), (req, res) => {
  const job = findJobBySlug(jobs.filter(isPublicJob), String(req.params.slug).slice(0, 200));
  if (!job || isSample(job)) return res.status(404).json({ ok: false, errors: ['job not found'] });
  if (!isLive(job)) return res.status(410).json({ ok: false, status: 'closed', errors: ['this job is no longer open'] });
  res.json({ ok: true, job: { ...publicJob(job), slug: jobPath(job).slice(6) } });
});
// The same two in the versioned API (integrations.js documents them).
app.get('/api/v1/public/jobs', limit('job-search', 120, 60 * 1000), (req, res) => jobsApi(req, res));
app.get('/api/v1/public/jobs/:slug', limit('job-search', 120, 60 * 1000), (req, res) => {
  const job = findJobBySlug(jobs.filter(isPublicJob), String(req.params.slug).slice(0, 200));
  if (!job || isSample(job)) return res.status(404).json({ error: { code: 'not_found', message: 'job not found' } });
  if (!isLive(job)) return res.status(410).json({ error: { code: 'closed', message: 'this job is no longer open' } });
  res.json({ data: { ...publicJob(job), slug: jobPath(job).slice(6) } });
});
app.get('/api/public/industries', limit('public-api', 120, 60 * 1000), (req, res) => {
  const live = openJobs().filter((j) => !isSample(j));
  res.json({
    ok: true,
    kindsOfWork: catalog.WORK_PAGES.map((w) => ({ slug: w.slug, name: w.name, url: `${BASE_URL}/jobs/${w.slug}`, openJobs: live.filter((j) => workOf(j) === w.work).length })),
    industries: catalog.JOB_INDUSTRIES.map((i) => ({ slug: i.slug, name: i.name, categories: i.categories, url: `${BASE_URL}/jobs/industry/${i.slug}`, openJobs: live.filter((j) => i.categories.includes(j.category)).length })),
    recruitmentDesks: catalog.INDUSTRIES.map((i) => ({ slug: i.slug, name: i.name, url: `${BASE_URL}/industries/${i.slug}` })),
    categories: jobCategories(),
  });
});
app.get('/api/public/site-config', limit('public-api', 120, 60 * 1000), (req, res) => {
  res.json({
    ok: true,
    site: {
      name: site.name, tagline: site.tagline, url: BASE_URL, email: site.email, phone: /0{5}/.test(site.phone) ? null : site.phone, whatsapp: realWhatsapp() ? site.whatsapp : null,
      social: Object.fromEntries(Object.entries(site.social || {}).filter(([, u]) => /^https?:\/\//.test(u))),
    },
    services: catalog.SERVICES.map((s) => ({ slug: s.slug, name: s.name, url: `${BASE_URL}/services/${s.slug}` })),
    hiringTypes: catalog.HIRE_OPTIONS, locations: jobLocations(), employmentTypes: JOB_TYPES, workArrangements: modes, kindsOfWork: WORK_KINDS.map(({ key, label }) => ({ key, label })),
    analytics: { cookies: false, personalData: false, honoursGlobalPrivacyControl: true },
  });
});
// What a browser may report itself (an application form opened). Counted, never stored per person.
app.post('/api/public/events', limit('public-events', 60), sameOrigin, (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const event = String(body.event || '');
  if (!siteAnalytics.CLIENT_EVENTS.includes(event)) return res.status(400).json({ ok: false, errors: ['unknown event'] });
  const job = /^[A-Za-z0-9_-]{1,40}$/.test(String(body.jobId || '')) ? jobs.find((j) => j.id === body.jobId && isLive(j)) : null;
  siteAnalytics.track(event, job ? WORK_KINDS.find((w) => w.key === workOf(job)).label : 'General application', req);
  res.status(204).end();
});

app.get('/api/jobs/:id', limit('job-search', 120, 60 * 1000), (req, res) => {
  const job = jobs.find((j) => j.id === req.params.id);
  if (!job || !isLive(job) || isSample(job)) return res.status(404).json({ ok: false, errors: ['job not found or no longer open'] });
  res.json({ ok: true, job: publicJob(job) });
});

// Anyone can flag a listing that looks fake, asks for money or is misleading.
// The team gets an email and sees it under Inbox → Reported jobs.
// Each report also opens (or adds to) a trust & safety case (trust.js).
const REPORT_REASONS = ['Looks fake or like a scam', 'Asks candidates to pay money', 'Asks for Aadhaar, bank details or an OTP', 'Pretends to be another company', 'Wrong or misleading details', 'Already filled or closed', 'Discriminatory or offensive', 'Has suspicious links or apps', 'Something else'];
app.post('/api/jobs/:id/report', limit('job-report', 5), (req, res, next) => {
  const job = jobs.find((j) => j.id === req.params.id);
  if (!job) return next();
  if (!isLive(job)) return next();
  const thanks = 'Thanks for telling us. Our team will check this job within one working day.';
  if (isBot(req.body)) return respond(req, res, [], thanks);
  const data = clean(req.body, ['reason', 'details', 'email']);
  const errors = validate(data, ['reason']);
  if (data.reason && !REPORT_REASONS.includes(data.reason)) errors.push('reason is invalid');
  if (errors.length) return respond(req, res, errors, thanks);
  const saved = saveSubmission('job-reports', { jobId: job.id, jobTitle: job.title, company: job.company, reason: data.reason, details: data.details.slice(0, 1000), email: data.email.toLowerCase() });
  mailer.jobReported(saved);
  // A reference and a private link to follow the report (trust.js).
  const r = trustHooks.reportJob(req, job, { ...data, details: data.details.slice(0, 1000) }, saved.id);
  const receipt = r && r.receipt;
  if (!receipt) return respond(req, res, [], thanks);
  if ((req.get('Accept') || '').includes('application/json')) return res.json({ ok: true, message: thanks, reference: receipt.reference, trackUrl: receipt.trackUrl, help: receipt.help });
  res.render('thanks', { title: 'Thank you', page: '', ok: true, message: `${thanks} Your reference is ${receipt.reference}. Follow it at ${receipt.trackUrl} (keep this link private). ${receipt.help}`, noindex: true });
});

// ---------- job alerts (double opt-in) ----------
// Alert each job at most once, the first time it goes live: saved searches
// with instant alerts and email-only alerts now, daily and weekly ones in
// their next email (job-recommendations.js).
function sendJobAlerts(job) {
  if (!isLive(job) || job.alertsSentAt) return 0;
  job.alertsSentAt = new Date().toISOString();
  return recommendations.dispatch(job);
}

app.post('/api/job-alerts', limit('job-alerts', 5), (req, res) => {
  if (isBot(req.body)) return respond(req, res, [], 'Almost done! Check your inbox and click the link to switch on your job alert.');
  const data = clean(req.body, ['email', 'category', 'location']);
  const errors = validate(data, ['email']);
  if (data.category && !jobCategories().includes(data.category)) errors.push('category is invalid');
  if (data.location && !jobLocations().includes(data.location) && !search.statesOf(jobLocations()).includes(data.location)) errors.push('location is invalid');
  // Signed in as a candidate (and it's their own email): the alert is on at
  // once, and the JSON reply includes it.
  const own = candidateAccounts.currentEmail(req);
  if (own && !errors.filter((e) => !/email/.test(e)).length && (!data.email || data.email.toLowerCase() === own)) {
    const r = center.createAlert(own, data.category, data.location);
    if (r.errors) return respond(req, res, r.errors);
    if ((req.get('Accept') || '').includes('application/json')) return res.status(r.status).json({ ok: true, alert: { id: r.alert.id, category: r.alert.category || null, location: r.alert.location || null }, existed: Boolean(r.existed) });
    return respond(req, res, [], r.existed ? 'You already have that job alert.' : 'Job alert on. Manage it in your account.');
  }
  if (!errors.length) {
    const email = data.email.toLowerCase();
    const existing = readSubmissions('job-alerts').find((s) => s.email === email && s.category === data.category && s.location === data.location);
    // Same reply either way, so the form can't be used to discover who is subscribed.
    if (!existing) {
      const sub = saveSubmission('job-alerts', { email, category: data.category, location: data.location, confirmed: false, token: crypto.randomBytes(24).toString('hex') });
      mailer.jobAlertConfirm(sub);
    } else if (!existing.confirmed) {
      mailer.jobAlertConfirm(existing);
    }
  }
  respond(req, res, errors, 'Almost done! Check your inbox and click the link to switch on your job alert.');
});

function findAlert(token) {
  const list = readSubmissions('job-alerts');
  return { list, sub: /^[a-f0-9]{48}$/.test(token) ? list.find((s) => s.token === token) : undefined };
}

app.get('/job-alerts/confirm/:token', (req, res) => {
  const { list, sub } = findAlert(req.params.token);
  if (!sub) return res.status(404).render('thanks', { title: 'Link expired', page: '', ok: false, message: 'This job alert link is no longer valid. You can set up a new alert on the Find Work page.', noindex: true });
  if (!sub.confirmed) {
    Object.assign(sub, { confirmed: true, confirmedAt: new Date().toISOString() });
    writeSubmissions('job-alerts', list);
    privacy.consent(sub.email, 'job-alerts', true, 'job alert confirmation link', { ref: sub.id });
  }
  const what = [sub.category || 'all', 'jobs', sub.location ? `in ${sub.location}` : ''].filter(Boolean).join(' ');
  res.render('thanks', { title: 'Job alert switched on', page: '', ok: true, message: `You'll get an email whenever we post ${what}.`, noindex: true });
});

// GET shows a button (mail scanners prefetch links); POST does the unsubscribe,
// which also serves RFC 8058 one-click List-Unsubscribe.
app.get('/job-alerts/unsubscribe/:token', (req, res) => {
  const { sub } = findAlert(req.params.token);
  res.render('unsubscribe', { title: 'Unsubscribe from job alerts', page: '', sub, noindex: true });
});

app.post('/job-alerts/unsubscribe/:token', (req, res) => {
  const { list, sub } = findAlert(req.params.token);
  // A saved search stays saved, with its emails off; an email-only alert goes.
  if (sub) privacy.consent(sub.email, 'job-alerts', false, 'unsubscribe link', { ref: sub.id });
  if (sub && sub.filters) {
    Object.assign(sub, { alertEnabled: false, pending: [], updatedAt: new Date().toISOString() });
    writeSubmissions('job-alerts', list);
    return res.render('thanks', { title: "You're unsubscribed", page: '', ok: true, message: `You won't get emails for your saved search “${sub.name}” any more. It stays in your account, where you can switch them back on.`, noindex: true });
  }
  if (sub) writeSubmissions('job-alerts', list.filter((s) => s !== sub));
  res.render('thanks', { title: "You're unsubscribed", page: '', ok: true, message: "You won't get this job alert any more. You can set up a new one any time on the Find Work page.", noindex: true });
});

app.post('/api/newsletter', limit('newsletter', 5), (req, res) => {
  if (isBot(req.body)) return respond(req, res, [], "You're subscribed!");
  const data = clean(req.body, ['email']);
  const errors = validate(data, ['email']);
  if (!errors.length && !readSubmissions('newsletter').some((s) => s.email.toLowerCase() === data.email.toLowerCase())) {
    saveSubmission('newsletter', data);
    privacy.consent(data.email, 'marketing-email', true, 'newsletter form');
  }
  respond(req, res, errors, "You're subscribed! Expect hiring insights and new roles in your inbox.");
});

// ---------- admin (team logins; see team.js) ----------
// ADMIN_USER / ADMIN_PASS is the built-in owner account; everyone else is
// invited from the Team tab and signs in with their own email and password.
const team = teamModule.create({ db, mailer, site, baseUrl: BASE_URL, ownerUser: ADMIN_USER, ownerPass: ADMIN_PASS, resetOwner2fa: process.env.RESET_OWNER_2FA === '1' });
const { adminAuth, requireAdmin } = team;
security.watchTeam(team);

// Data retention (off unless switched on in Settings): runs at start and daily.
const retention = retentionModule.create({ db, site, uploadsDir: UPLOADS_DIR, readSubmissions, writeSubmissions, log: team.log });
// The retention policy (privacy.js) adds the security log, team activity,
// consent records, data requests and closed incidents.
let securityDesk = null;
const runRetention = ops.track('data-retention', () => {
  const done = retention.run();
  const p = privacy.policy();
  const more = { ...privacy.prune(p), securityLog: security.prune(p.securityLogDays), teamActivity: team.pruneActivity(p.securityLogDays), incidents: securityDesk ? securityDesk.prune(p.incidentYears) : 0 };
  if (Object.values(more).some(Boolean)) team.log(null, 'Retention policy clean-up', Object.entries(more).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', '));
  return { ...done, ...more };
}, 24 * 60 * 60 * 1000);
runRetention();
setInterval(runRetention, 24 * 60 * 60 * 1000).unref();

// Daily backups of the database and the uploads folder, kept next to the
// database unless BACKUP_DIR says otherwise.
const backups = backupsModule.create({ db, dir: process.env.BACKUP_DIR ? path.resolve(process.env.BACKUP_DIR) : path.join(path.dirname(DB_FILE), 'backups'), log: team.log, keep: () => privacy.policy().backupDays, uploadsDir: UPLOADS_DIR });
backups.start();

// Sign-in cookies ride along on cross-site form posts, so every admin write must
// come from a page on this same host.
function sameOrigin(req, res, next) {
  const src = req.get('Origin') || req.get('Referer');
  try {
    if (src && new URL(src).host === req.get('Host')) return next();
  } catch (e) { /* malformed header falls through to 403 */ }
  res.status(403).send('Cross-site request blocked');
}

const ADMIN_PAGE_SIZE = 50;
// The admin navigation, grouped the way the team works (Applications first).
const TAB_GROUPS = [
  ['Overview', ['dashboard', 'reports']],
  ['Recruiting', ['applications', 'jobs', 'talent', 'interviews']],
  ['Clients & billing', ['clients', 'placements']],
  ['Inbox', ['hire-requests', 'contacts', 'job-reports', 'job-alerts', 'newsletter']],
  ['Content', ['blog', 'templates']],
  ['Admin', ['settings', 'team', 'activity']],
];
const TAB_LABELS = { clients: 'Employers', 'hire-requests': 'Employer enquiries', contacts: 'Support requests', 'job-alerts': 'Job alerts', 'job-reports': 'Reported jobs' };
const ADMIN_TABS = ['dashboard', 'reports', 'jobs', 'talent', 'interviews', 'placements', 'clients', ...FORM_TYPES, 'templates', 'blog', 'settings', 'team', 'activity'];
// Recruiters don't see these tabs.
const ADMIN_ONLY_TABS = ['settings', 'team', 'activity'];
const tabsFor = (user) => agencyRoles.tabsAllowed(user, ADMIN_TABS.filter((t) => user.role === 'Admin' || !ADMIN_ONLY_TABS.includes(t)));
const adminUrl = (tab, msg) => `/admin?tab=${tab}${msg ? `&msg=${encodeURIComponent(msg)}` : ''}`;

team.register(app, { sameOrigin, adminUrl });

// ----- ownership -----
// Jobs have a recruiter who owns them; an application belongs to its job's
// owner unless someone is assigned to it directly.
const appOwner = (a) => a.ownerId || (jobWithId(a.jobId) || {}).ownerId || '';
const ownerFilter = (req) => (['me', 'none'].includes(req.query.owner) ? req.query.owner : team.members().some((u) => u.id === req.query.owner) ? req.query.owner : '');
const matchesOwner = (ownerId, filter, user) => (filter === 'me' ? ownerId === user.id : filter === 'none' ? !ownerId : ownerId === filter);
const validOwner = (id) => (team.members().some((u) => u.id === id) ? id : '');

// Called per request, by which time `hiring` (below) is set up.
const companyRunsApp = (a) => hiring.selfManaged(jobs.find((j) => j.id === a.jobId));
const interviewDesk = interviews.register(app, { adminAuth, sameOrigin, readSubmissions, writeSubmissions, mailer, site, adminUrl, baseUrl: BASE_URL, limit, db, events, companyRuns: companyRunsApp });
const clients = employers.register(app, {
  db, site, mailer, baseUrl: BASE_URL, adminAuth, sameOrigin, adminUrl, limit, downloadLinks, linkExpired,
  readSubmissions, saveSubmission, getJobs: () => jobs, appStatuses: APP_STATUSES,
  writeSubmissions, uploadsDir: UPLOADS_DIR, skillMatch, placementsFor: (emp) => billing.forClient(emp), timesheetsFor: (emp) => timesheets.forClient(emp),
  sms: require('./sms'), companyContext: () => ({ cities: jobLocations().filter((l) => l !== 'Remote'), states: INDIAN_STATES }), events, notify, leadCapture,
});

// An employer's own job as job seekers will see it, at any stage (draft,
// waiting for review, paused...), so they can check it before sending it.
app.get('/employer/jobs/:id/preview', clients.requireEmployer, (req, res, next) => {
  const job = jobs.find((j) => j.id === req.params.id && j.employerId === req.employer.id && employerCan(req.member, 'job.view', j));
  if (!job) return next();
  res.set('Cache-Control', 'private, no-store').set('X-Robots-Tag', 'noindex').render('job', jobPageLocals(req, job, { preview: true }));
});

// "Post a Job": signed-in employers go to the job form; everyone else logs in
// (or creates an account from there) and comes back to it.
app.get('/post-a-job', (req, res) => res.redirect(clients.currentEmployer(req) ? '/employer/jobs/new' : `/employer/login?next=${encodeURIComponent('/employer/jobs/new')}`));

// ---------- employers hiring for themselves ----------
// Their jobs (draft, the team's check, live, paused, closed), the people who
// applied, status changes and interviews: employer-hiring.js.
const hiring = employerHiring.register(app, {
  site, mailer, baseUrl: BASE_URL, limit, sameOrigin, adminAuth, adminUrl, clients, readSubmissions, writeSubmissions, saveSubmission, uploadsDir: UPLOADS_DIR, downloadLinks, linkExpired, sendCsv,
  addApplicant: { save: (...args) => saveApplication(...args), upload, vet: resumeCheck.vet, validate, sources: reportsModule.MANUAL_SOURCES },
  isLive, getJobs: () => jobs, saveJobs, parseJob, nextJobId, todayIst, publicJob, jobPath, sendJobAlerts, alertedNote: (n) => alertedNote(n),
  appStatuses: APP_STATUSES, moveStage: history.moveStage, interviewDesk, parseInterview: interviews.parseInterview, interviewModes: interviews.MODES, interviewDurations: interviews.DURATIONS,
  formatIst: interviews.formatIst, skillMatch, events,
  jobFormLocals: (job, errors) => ({ job, errors, modes, jobTypes: JOB_TYPES, categoryGroups: groupCategories(jobCategories()), workKinds: WORK_KINDS, jobLocations: jobLocations() }),
});
// The applicant tracking on top of it: pipeline, notes, offers, scorecards, metrics.
const atsDesk = employerAts.register(app, {
  site, mailer, baseUrl: BASE_URL, limit, sameOrigin, clients, hiring, readSubmissions, writeSubmissions, getJobs: () => jobs,
  interviewDesk, moveStage: history.moveStage, formatIst: interviews.formatIst, todayIst, events, db,
});
// Filled in by agency.js: which requisition and contract a new placement belongs to.
const placementHooks = {};
const billing = placements.register(app, {
  db, site, mailer, baseUrl: BASE_URL, adminAuth, requireAdmin, requireBilling: team.requireBilling, sameOrigin, adminUrl, readSubmissions, writeSubmissions,
  getJobs: () => jobs, clients, requireEmployer: clients.requireEmployer, hooks: placementHooks,
});
// Live figures for the homepage and About (live-figures.js): counted again only after jobs,
// placements or candidates change.
const liveFigures = require('./live-figures');
let liveFigureCache = null;
db.onChange((collection) => { if (['jobs', 'placements', 'candidates'].includes(collection)) liveFigureCache = null; });
const liveFigureList = () => (liveFigureCache ||= liveFigures.measure({ jobs, placements: billing.read(), candidates: readSubmissions('candidates'), isPublicJob }));
app.locals.figuresFor = (s) => liveFigures.figuresFor(s, liveFigureList);
app.locals.liveFigureList = liveFigureList;
app.locals.liveFigureMin = liveFigures.MIN;
const templates = bulk.register(app, {
  db, site, mailer, adminAuth, requireAdmin, sameOrigin, adminUrl, readSubmissions, writeSubmissions,
  getJobs: () => jobs, team, appStatuses: APP_STATUSES, uploadsDir: UPLOADS_DIR, events,
});
const reports = reportsModule.create({ readSubmissions, getJobs: () => jobs, getPlacements: () => billing.read(), team, appOwner });
const candidateAccounts = candidates.register(app, {
  db, mailer, baseUrl: BASE_URL, sameOrigin, limit, readSubmissions, writeSubmissions,
  uploadsDir: UPLOADS_DIR, getJobs: () => jobs, formatIst: interviews.formatIst, interviewIcs, site,
  contractsFor: (email) => timesheets.forCandidate(email),
  upload, saveApplication, isBot, isSample, isLive, resumeNeeded, skillMatch, saveSubmission, jobCategories, jobLocations,
  vetUpload: resumeCheck.vet, downloadLinks, linkExpired, jobTypes: JOB_TYPES, modes, stateOf: search.stateOf,
  interviewResponded: (...args) => atsDesk.interviewResponded(...args), offerResponded: (...args) => atsDesk.offerAnsweredByCandidate(...args), events, notify,
  recommendFor: (...args) => recommendations.recommend(...args), analytics: siteAnalytics, push, privacy,
  audit: (...args) => trustDesk.record(...args),
});

// Recommended jobs with match explanations, saved searches with daily or
// weekly alerts, and filling a profile from a resume (job-recommendations.js).
const describeFilters = (f) => {
  const level = search.EXPERIENCE_LEVELS.find((l) => l.key === f.experience);
  const group = JOB_GROUPS.find((g) => g.key === f.group);
  const work = WORK_KINDS.find((w) => w.key === f.work);
  const parts = [
    f.q && `“${f.q}”`, group && group.label, work && work.label, (f.categories || []).join(', '), f.location, f.mode, f.type,
    level && level.label, f.minPay && `₹${Number(f.minPay).toLocaleString('en-IN')}+ a month`, (f.skills || []).length && `Skills: ${f.skills.join(', ')}`,
    f.company, f.shift && `${f.shift} shift`,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ').slice(0, 150) : 'All jobs';
};
const recommendations = jobRecommendations.register(app, {
  readSubmissions, writeSubmissions, saveSubmission, sameOrigin, limit, site, getJobs: () => jobs, isLive, isSample, jobPath, events,
  parseFilters: (input) => jobFilters(input), matchesFilters: (job, f) => findJobs([job], { categories: [], ...f }).jobs.length > 0,
  searchHref: (f) => paginate([], { size: 1, query: filterQuery({ categories: [], ...f, sort: '' }), path: '/jobs' }).pager.urlFor(1), describeFilters,
  upload, vetUpload: resumeCheck.vet, resumes, allJobSkills, uploadsDir: UPLOADS_DIR, candidates: candidateAccounts.helpers,
});
// Daily and weekly saved-search emails that are due, every hour (SAVED_SEARCH_SCAN_MS for tests).
setInterval(() => { try { recommendations.digestScan(); } catch (e) { console.error('Saved search emails failed:', e.message); } }, Number(process.env.SAVED_SEARCH_SCAN_MS) || 60 * 60 * 1000).unref();

// Finding candidates who agreed to be found, for verified employers.
const messageTemplatesDesk = messageTemplates.register(app, { readSubmissions, writeSubmissions, saveSubmission, sameOrigin, limit, adminAuth, clients, teamLog: (...args) => team.log(...args) });
employerDiscovery.register(app, {
  readSubmissions, writeSubmissions, saveSubmission, sameOrigin, limit, site, getJobs: () => jobs, isLive, isSample, jobPath, clients, events, paginate,
  stateOf: search.stateOf, jobTypes: JOB_TYPES, contacts: () => contacts,
});

// Recruitment agency and staffing: contracts, requisitions, assignments, invoice drafts, reports.
const agencyDesk = agency.register(app, {
  db, team, clients, billing, readSubmissions, writeSubmissions, saveSubmission, getJobs: () => jobs, adminAuth, sameOrigin, limit, site, events,
  ownerOf: appOwner, hooks: placementHooks, requireEmployer: clients.requireEmployer, requireEmployerApi: clients.requireEmployerApi, can: employerCan,
});
// Workers after placement: onboarding, documents, shifts, attendance and timesheets.
const workforceDesk = workforce.register(app, {
  team, clients, billing, agency: agencyDesk, candidates: candidateAccounts, readSubmissions, writeSubmissions, saveSubmission, adminAuth, sameOrigin, limit, site, saveSite,
  notify, mailer, baseUrl: BASE_URL, uploadsDir: UPLOADS_DIR, downloadLinks, linkExpired, vetDocument: resumeCheck.vetDocument, hooks: placementHooks,
  requireEmployer: clients.requireEmployer, requireCandidate: candidateAccounts.requireCandidate, can: employerCan,
});
// The client's self-service portal: contract documents to sign, bulk hiring
// requests, shortlist answers, interviews, invoices, reports and the team.
clientPortal.register(app, {
  team, clients, billing, agency: agencyDesk, workforce: workforceDesk, readSubmissions, writeSubmissions, saveSubmission, adminAuth, sameOrigin, limit, site, mailer, baseUrl: BASE_URL,
  requireEmployer: clients.requireEmployer, requireEmployerApi: clients.requireEmployerApi, can: employerCan, getJobs: () => jobs, secret: db.metaGet('secret:links'),
});
// Hireriv's own sales CRM: leads, pipeline, follow-ups, proposals and the
// hand-over of won clients to recruitment.
const crmDesk = crm.register(app, {
  team, clients, billing, agency: agencyDesk, notify, mailer, site, limit, sameOrigin, adminAuth, readSubmissions, writeSubmissions, saveSubmission,
  baseUrl: BASE_URL, secret: db.metaGet('secret:links'), analytics: siteAnalytics,
});
leadCapture.capture = crmDesk.capture;

// Platform trust & safety: company checks, job moderation, complaint cases,
// appeals, the audit history, system health and access control.
const trustDesk = trust.register(app, {
  db, team, clients, hiring, getJobs: () => jobs, saveJobs, jobPath, readSubmissions, writeSubmissions, saveSubmission, adminAuth, sameOrigin, limit, isBot,
  mailer, notify, site, baseUrl: BASE_URL, uploadsDir: UPLOADS_DIR, downloadLinks, linkExpired, vetDocument: resumeCheck.vetDocument,
  candidateEmail: (req) => candidateAccounts.currentEmail(req), ops, backups,
});
trustHooks.reportJob = trustDesk.reportJob;
// Following a company: a saved search for that company's jobs only, sent as
// soon as a new job goes live (job-recommendations.js does the matching and
// the emails, with the usual unsubscribe link). Job seekers manage it with
// their other saved searches; employers see how many follow them.
function companyFollows() {
  const isFollow = (s, name) => s.filters && Object.keys(s.filters).length === 1 && String(s.filters.company || '').toLowerCase() === String(name).toLowerCase();
  const followOf = (email, emp) => (email ? recommendations.subsOf(email).find((s) => isFollow(s, emp.company)) : null) || null;
  return {
    stateFor: (req, emp) => ({ signedIn: Boolean(candidateAccounts.currentEmail(req)), following: Boolean(followOf(candidateAccounts.currentEmail(req), emp)) }),
    follow(req, emp) {
      const email = candidateAccounts.currentEmail(req);
      if (followOf(email, emp)) return { ok: true };
      const r = recommendations.createSearch(email, { name: `Jobs at ${emp.company}`, filters: { company: emp.company }, frequency: 'instant', alertEnabled: true });
      if (r.errors) return { ok: false, error: r.errors[0] };
      siteAnalytics.track('company-follow', 'Follow', req);
      return { ok: true };
    },
    unfollow(req, emp) {
      const email = candidateAccounts.currentEmail(req);
      const s = followOf(email, emp);
      if (s) recommendations.deleteSearch(email, s.id);
      return { ok: true };
    },
    count: (emp) => new Set(readSubmissions('job-alerts').filter((s) => s.confirmed && s.alertEnabled !== false && isFollow(s, emp.company)).map((s) => s.email)).size,
    currentEmail: (req) => candidateAccounts.currentEmail(req),
  };
}
app.locals.followersOf = (emp) => (emp ? companyFollows().count(emp) : 0);

// Company verification with the representative and documents, public
// company pages and the labels candidates see (company-trust.js).
const companyTrust = require('./company-trust').register(app, {
  db, clients, getJobs: () => jobs, jobPath, readSubmissions, writeSubmissions, saveSubmission, sameOrigin, limit, isBot, mailer, site, baseUrl: BASE_URL,
  uploadsDir: UPLOADS_DIR, vetDocument: resumeCheck.vetDocument, trust: trustDesk, isLive,
  follows: companyFollows(),
});
trustHooks.labelsFor = companyTrust.labelsFor;
// A job seeker picks one of the interview times an employer offered.
app.post('/account/interviews/:appId/choose', candidateAccounts.requireCandidate, limit('interview-answer', 20), sameOrigin, (req, res) => {
  const r = hiring.chooseInterviewTime(req.candidateEmail, req.params.appId, String(req.body.offerId || ''), String(req.body.at || ''));
  const msg = r.error || `Booked: your interview for ${r.jobTitle} is on ${interviews.formatIst(r.at)}. You'll get a calendar invite by email.`;
  res.redirect(303, `/account/interviews?msg=${encodeURIComponent(msg)}`);
});
trustHooks.hrContactFor = companyTrust.hrContactFor;
trustHooks.companyPaths = companyTrust.companyPaths;

// The public API (/api/v1) for companies' own systems: credentials, tokens,
// scopes, signed webhooks, the sandbox and the developer portal (integrations.js).
require('./openapi').register(app, { baseUrl: BASE_URL, site, limit, clients });
const integrationsDesk = require('./integrations').create({
  db, app, clients, hiring, getJobs: () => jobs, readSubmissions, limit, sameOrigin, adminAuth, mailer, site, baseUrl: BASE_URL, record: trustDesk.record, roles: agencyRoles,
  adminNav: (req) => ({ roleLabel: (agencyRoles.ROLE_INFO[req.admin.role] || {}).label || req.admin.role, can: (a) => agencyRoles.can(req.admin, a), strong: team.has2fa(req.admin.id) }),
});
integrationsDesk.tap(events, history);

// The AI recruitment assistant: drafts, match explanations, resume summaries,
// interview questions and the candidates' career assistant (ai-assistant.js).
const aiDesk = require('./ai-assistant').create({
  db, app, clients, can: employerCan, getJobs: () => jobs, readSubmissions, sameOrigin, limit, adminAuth, requireAdmin, roles: agencyRoles, record: trustDesk.record, site, jobPath,
  candidates: { ...candidateAccounts.helpers, currentEmail: candidateAccounts.currentEmail }, recommend: (...args) => recommendations.recommend(...args), privacy,
  adminNav: (req) => ({ roleLabel: (agencyRoles.ROLE_INFO[req.admin.role] || {}).label || req.admin.role, can: (a) => agencyRoles.can(req.admin, a), strong: team.has2fa(req.admin.id) }),
});

// Reviewed translations of job listings (job-translations.js): drafted by
// the AI assistant or copied, checked, approved by the employer (or the team
// for its own jobs), and shown with the original one click away.
jobTranslations = require('./job-translations').create({
  db, app, getJobs: () => jobs, hiring, clients, adminAuth, roles: agencyRoles, sameOrigin, limit, site, jobPath, ai: aiDesk, record: trustDesk.record,
  adminNav: (req) => ({ roleLabel: (agencyRoles.ROLE_INFO[req.admin.role] || {}).label || req.admin.role, can: (a) => agencyRoles.can(req.admin, a), strong: team.has2fa(req.admin.id) }),
});

// Security alerts, incidents, data requests and retention (security.js,
// privacy.js), on the trust & safety pages.
const protectView = (req, res, locals, status = 200) => {
  res.set('Cache-Control', 'no-store');
  res.status(status).render('admin-protect', {
    page: 'admin', noindex: true, admin: req.admin, errors: [], msg: String(req.query.msg || '').slice(0, 300), roleLabel: (agencyRoles.ROLE_INFO[req.admin.role] || {}).label || req.admin.role,
    can: (a) => agencyRoles.can(req.admin, a), strong: team.has2fa(req.admin.id), ...locals,
  });
};
securityDesk = securityModule.register(app, {
  db, security, team, adminAuth, sameOrigin, limit, trust: trustDesk, view: protectView, readSubmissions,
  rotateDownloadLinks: () => db.metaSet('secret:links', crypto.randomBytes(32).toString('hex')),
});
const { requireConfirmed } = securityDesk;
privacyModule.register(app, {
  db, privacy, mailer, notify, site, baseUrl: BASE_URL, team, adminAuth, sameOrigin, limit, isBot, trust: trustDesk, view: protectView, requireConfirmed,
  candidates: candidateAccounts, deleteCandidate: (email) => { aiDesk.erase(String(email).toLowerCase()); return candidateAccounts.deleteEverything(String(email).toLowerCase()); }, retention, readSubmissions,
  setCandidateMonths: (months, user) => {
    site.retentionMonths = months;
    saveSite();
    team.log(user, months ? `Turned on data retention: ${months} months` : 'Turned off data retention');
    if (months) retention.run();
  },
});
// Accounts deleted before an older backup was restored are deleted again.
{
  const replayed = privacy.replayErasures((email) => candidateAccounts.deleteEverything(email));
  if (replayed) console.log(`Applied ${replayed} earlier account deletion${replayed === 1 ? '' : 's'} again after a restore`);
}

// Employer plans, online payments, invoices, refunds and reconciliation
// (subscriptions.js, billing-routes.js). The gateway's keys come only from the
// environment and stay on the server.
const gateway = paymentGateway.fromEnv(process.env);
const plansStore = subscriptions.create({ db, site, gateway, validGstin: employers.validGstin });
plansStore.seedPlans();
hiring.hooks.jobLimit = (emp) => plansStore.limitsOf(emp).jobs;
clients.hooks.seatLimit = (emp) => plansStore.limitsOf(emp).seats;
const contacts = contactCredits.create({ db, store: plansStore });
const billingDesk = billingRoutes.register(app, {
  db, site, mailer, notify, store: plansStore, gateway, team, clients, placements: billing, getJobs: () => jobs, adminAuth, sameOrigin, limit, requireConfirmed,
  trust: trustDesk, baseUrl: BASE_URL, sendCsv, ops, contacts,
});
if (gateway.ready && process.env.NODE_ENV === 'production' && gateway.sandbox) console.warn('Payments: using the provider sandbox (test keys) on the live site');
if (gateway.ready && !gateway.webhooks) console.warn('Payments: set the webhook secret so payments confirmed by the provider are recorded even if the browser closes');
const runBilling = ops.track('billing-renewals', () => billingDesk.daily(), 6 * 60 * 60 * 1000);
setTimeout(() => runBilling().catch((e) => console.error('Billing renewals:', e.message)), Number(process.env.BILLING_DELAY_MS) || 30000).unref();
setInterval(() => runBilling().catch((e) => console.error('Billing renewals:', e.message)), Number(process.env.BILLING_EVERY_MS) || 6 * 60 * 60 * 1000).unref();

// Recruitment analytics: dashboards for the team and for each employer, the
// /api/analytics/* reports and their CSV exports (analytics.js).
const analyticsCore = analytics.register(app, {
  writeSubmissions, sameOrigin, events: () => events,
  readSubmissions, getJobs: () => jobs, billing, team, clients, agency: agencyDesk, appOwner, siteAnalytics, trust: trustDesk, ops,
  plans: plansStore, onChange: db.onChange,
  limit, adminAuth, requireEmployer: clients.requireEmployer, sendCsv,
});

// Website conversion counts for the team (Admins, recruitment and sales managers).
app.get('/admin/site-analytics', adminAuth, (req, res) => {
  if (!agencyRoles.can(req.admin, 'site.analytics')) return res.status(403).render('thanks', { title: 'Not part of your role', page: '', ok: false, message: 'Your role does not include website analytics.', noindex: true });
  res.render('admin-site-analytics', { title: 'Website analytics', page: 'admin', noindex: true, admin: req.admin, report: siteAnalytics.report(req.query), roleLabel: (agencyRoles.ROLE_INFO[req.admin.role] || {}).label || req.admin.role, can: (a) => agencyRoles.can(req.admin, a) });
});

// The notification center, its API, preferences, job alerts and delivery reports.
const center = notificationCenter.register(app, {
  notify, push, team, clients: () => clients, candidates: () => candidateAccounts, getJobs: () => jobs, sameOrigin, limit, readSubmissions, writeSubmissions, saveSubmission,
  jobCategories, jobLocations, adminAuth, requireAdmin, siteName: site.name, analytics: siteAnalytics, privacy,
});
// The worker sends queued emails (and retries failed ones); scheduled checks
// find feedback that is due and offers about to expire; old records go.
if (process.env.NOTIFY_WORKER !== 'off') notify.start();
const pruneNotifications = ops.track('notification-prune', () => notify.prune(), 24 * 3600000);
pruneNotifications();
setInterval(pruneNotifications, 24 * 3600000).unref();
const scanEvents = ops.track('scheduled-reminders', () => {
  events.scan(todayIst);
  try { events.hireOverdueScan(hireOverdue); } catch (e) { console.error('Enquiry reminders failed:', e.message); }
  try { events.jobClosingSoonScan(todayIst()); } catch (e) { console.error('Closing-soon reminders failed:', e.message); }
  try { events.leadSummaryScan(hireOverdue); } catch (e) { console.error('Weekly enquiry summary failed:', e.message); }
  try { events.analyticsWeeklyScan(); } catch (e) { console.error('Weekly analytics email failed:', e.message); }
  try { events.todoEmailScan(); } catch (e) { console.error('Morning to-do emails failed:', e.message); }
  try { events.timesheetReminderScan(); } catch (e) { console.error('Timesheet reminders failed:', e.message); }
  try { events.timesheetWaitingScan(); } catch (e) { console.error('Waiting timesheet reminders failed:', e.message); }
}, 60 * 60 * 1000);
// The first check a minute after start (REMINDER_DELAY_MS changes it, for tests).
setTimeout(scanEvents, Number(process.env.REMINDER_DELAY_MS) || 60 * 1000).unref();
setInterval(scanEvents, 60 * 60 * 1000).unref();
// Candidates who turned off "let recruiters find me" stay out of the Talent pool.
const searchableApplications = (list) => {
  const hidden = candidateAccounts.hiddenFromSearch();
  return hidden.size ? list.filter((a) => !hidden.has(String(a.email).toLowerCase())) : list;
};
// With data retention on, accounts left with no applications and unused for the retention period go too.
const pruneAccounts = ops.track('candidate-account-prune', () => candidateAccounts.pruneAccounts(site.retentionMonths || 0), 24 * 60 * 60 * 1000);
pruneAccounts();
setInterval(pruneAccounts, 24 * 60 * 60 * 1000).unref();
const timesheets = timesheetsModule.register(app, {
  db, mailer, baseUrl: BASE_URL, sameOrigin, limit, adminAuth, requireAdmin, clients,
  requireCandidate: candidateAccounts.requireCandidate, requireEmployer: clients.requireEmployer,
});

// The team adds people who applied by WhatsApp, phone call, walk-in or referral.
const addCandidatePage = (req, res, f, errors, status = 200) =>
  res.status(status).render('admin-add-candidate', { title: 'Add a candidate', page: 'admin', f, errors, jobs: openJobs(), channels: reportsModule.MANUAL_SOURCES });

app.get('/admin/applications/new', adminAuth, (req, res) =>
  addCandidatePage(req, res, { jobId: String(req.query.job || ''), source: 'whatsapp-chat' }, []));

app.post('/admin/applications/new', adminAuth, sameOrigin, (req, res) => {
  upload.single('resume')(req, res, (err) => {
    const f = clean(req.body, ['jobId', ...APPLICATION_FIELDS, 'source', 'notes']);
    const errors = err ? [err.code === 'LIMIT_FILE_SIZE' ? 'resume must be under 5 MB' : err.message] : validate(f, ['name', 'phone']);
    const job = openJobs().find((j) => j.id === f.jobId);
    if (f.jobId && !job) errors.push('pick an open job, or General application');
    if (!reportsModule.MANUAL_SOURCES[f.source]) errors.push('choose how they reached us');
    if (errors.length) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return addCandidatePage(req, res, f, errors, 400);
    }
    const data = { jobId: job ? job.id : 'general', source: f.source };
    for (const k of APPLICATION_FIELDS) data[k] = f[k];
    const extra = { addedBy: req.admin.name, addedById: req.admin.id, addedVia: reportsModule.MANUAL_SOURCES[f.source], notes: f.notes };
    resumeCheck.vet(req.file).then((bad) => {
      if (bad) return addCandidatePage(req, res, f, [bad], 400);
      return saveApplication(data, req.file, job, extra).then(({ app, updated }) => {
      if (updated && f.notes) {
        const list = readSubmissions('applications');
        const a = list.find((x) => x.id === app.id);
        a.notes = [a.notes, f.notes].filter(Boolean).join('\n');
        writeSubmissions('applications', list);
      }
      res.redirect(adminUrl('applications', updated ? `${data.name} had already applied for ${app.jobTitle}, so their application was updated` : `Added ${data.name} for ${app.jobTitle}`));
      });
    }).catch((e) => {
      console.error(e);
      addCandidatePage(req, res, f, ['could not save, please try again'], 500);
    });
  });
});

app.get('/admin', adminAuth, (req, res) => {
  if (agencyRoles.SALES_ROLES.includes(req.admin.role)) return res.redirect('/admin/crm');
  if (agencyRoles.TRUST_ROLES.includes(req.admin.role)) return res.redirect('/admin/overview');
  const tabs = tabsFor(req.admin);
  const tab = tabs.includes(req.query.tab) ? req.query.tab : tabs.includes('dashboard') ? 'dashboard' : tabs[0];
  // A shared read-only copy (db.snapshot): parsing every application on each
  // admin page view held up every other request. Copy a row before changing it.
  const applications = db.snapshot('applications');
  // Counts kept until the applications change (app-totals.js); the tab counts
  // come from SQLite instead of reading every submission.
  const totals = appTotals(applications);
  // The Interviews tab and dashboard list only jobs the team runs; a company
  // running its own job manages its interviews (counted, not listed).
  const companyJobIds = companyJobIdSet();
  const teamIvApps = teamInterviewApps(totals, companyJobIds);
  const counts = { dashboard: '', reports: '', settings: '', activity: '', templates: templates.read().length, team: team.members().length, blog: posts.length, interviews: interviews.upcoming(teamIvApps).length, placements: billing.read().length, clients: clients.read().length, jobs: jobs.length, talent: totals.people, ...Object.fromEntries(FORM_TYPES.map((t) => [t, db.count(t)])) };
  const members = team.members();
  const memberName = Object.fromEntries(members.map((u) => [u.id, u.name]));
  const tabGroups = TAB_GROUPS.map(([label, list]) => [label, list.filter((t) => tabs.includes(t))]).filter(([, list]) => list.length);
  const locals = { title: 'Admin', page: 'admin', tab, tabs, tabGroups, tabLabels: TAB_LABELS, counts, status: '', msg: String(req.query.msg || ''), members, memberName, pager: null };
  // Long tables are shown 50 rows at a time; CSV exports still include everything.
  const pageOf = (list) => paginate(list, { page: req.query.page, size: ADMIN_PAGE_SIZE, query: req.query, path: '/admin' });

  if (tab === 'dashboard') return res.render('admin', { ...locals, rows: [], dash: buildDashboard(applications, req.admin, totals), setupTodo: req.admin.role === 'Admin' ? setupTodo() : [], todo: { ...teamTodoFor(req.admin, applications), email: { on: teamTodoEmailOn(req.admin.id), action: '/admin/todo-email' } } });
  if (tab === 'team') return res.render('admin', { ...locals, rows: team.list(), roles: team.ROLES, roleInfo: agencyRoles.ROLE_INFO, requires2fa: team.requires2fa(), my2fa: team.has2fa(req.admin.id) });
  if (tab === 'templates') return res.render('admin', { ...locals, rows: templates.read(), placeholders: bulk.PLACEHOLDERS });
  if (tab === 'reports') return res.render('admin', { ...locals, rows: [], report: reports.build({ period: String(req.query.period || ''), isAdmin: agencyRoles.can(req.admin, 'money.view') }), inr: billing.inr });
  if (tab === 'activity') {
    const who = String(req.query.user || '');
    const { rows, pager } = pageOf(team.activity({ userId: who }));
    return res.render('admin', { ...locals, rows, pager, who, people: team.list() });
  }
  if (tab === 'jobs') {
    const applicants = totals.perJob;
    const owner = ownerFilter(req);
    const { rows, pager } = pageOf(owner ? jobs.filter((j) => matchesOwner(j.ownerId || '', owner, req.admin)) : jobs);
    return res.render('admin', { ...locals, rows, pager, applicants, owner, isStaleJob, jobAgeDays, staleDays: STALE_JOB_DAYS });
  }
  if (tab === 'applications') {
    const placedApps = new Set(billing.read().map((p) => p.appId));
    const statusOf = (a) => a.status || 'New';
    const status = APP_STATUSES.includes(req.query.status) ? req.query.status : '';
    const sort = req.query.sort === 'match' ? 'match' : '';
    const owner = ownerFilter(req);
    // Jobs by id, and the skill match worked out only for the rows on screen
    // (or for every row when sorting by it): with tens of thousands of
    // applications, matching them all on every page view took seconds.
    const jobById = new Map(jobs.map((j) => [j.id, j]));
    const jobId = String(req.query.jobId || '');
    const selectedJob = jobId ? jobById.get(jobId) : null;
    if (jobId && !selectedJob) return res.status(404).render('404', { title: 'Job not found', page: 'admin', noindex: true });
    const matchOf = (a) => skillMatch(a, jobById.get(a.jobId));
    // From the dashboard's list of what needs attention.
    const todo = agencyRoles.can(req.admin, 'candidates.message') ? teamTodo.todoKey(req.query.todo) : '';
    const inTodoScope = todo ? teamTodo.scopeFor(req.admin, jobs, appOwner) : null;
    const scoped = (selectedJob ? applications.filter((a) => a.jobId === selectedJob.id) : applications)
      .filter((a) => !owner || matchesOwner(appOwner(a), owner, req.admin))
      .filter((a) => !todo || teamTodo.matches(todo, a, inTodoScope, Date.now(), placedApps));
    const byStatus = selectedJob ? {} : totals.byStatus;
    if (selectedJob) {
      for (const a of scoped) {
        const stage = statusOf(a);
        byStatus[stage] = (byStatus[stage] || 0) + 1;
      }
    }
    const statusCounts = Object.fromEntries(APP_STATUSES.map((s) => [s, byStatus[s] || 0]));
    let all = status ? scoped.filter((a) => statusOf(a) === status) : scoped;
    if (sort) all = all.map((a) => ({ ...a, match: matchOf(a) })).sort((a, b) => (b.match?.score ?? -1) - (a.match?.score ?? -1));
    const { rows: page, pager } = pageOf(all);
    const rows = page.map((a) => ({ ...a, owner: appOwner(a), match: sort ? a.match : matchOf(a), employerRuns: hiring.selfManaged(jobById.get(a.jobId)) }));
    for (const a of rows) a.timeline = history.timeline(a); // only for the rows on screen
    return res.render('admin', { ...locals, rows, pager, owner, selectedJob, applicationCount: selectedJob ? scoped.length : counts.applications, todoLabel: teamTodo.LABELS[todo] || '', statuses: APP_STATUSES, statusCounts, status, sort, clientOptions: clients.read().filter((c) => c.active), placedApps, templates: templates.read(), backUrl: req.originalUrl.replace(/&msg=[^&]*/, ''), jobClient: Object.fromEntries(jobs.map((j) => [j.id, j.employerId || ''])) });
  }
  if (tab === 'blog') return res.render('admin', { ...locals, rows: posts });
  if (tab === 'clients') {
    const money = billing.byClient();
    const rows = clients.read().map((c) => ({ ...c, jobCount: jobs.filter((j) => j.employerId === c.id).length, requestCount: readSubmissions('hire-requests').filter((h) => h.employerId === c.id).length, money: money[c.id] || null }));
    return res.render('admin', { ...locals, rows, inr: billing.inr });
  }
  if (tab === 'interviews') {
    const up = interviews.upcoming(teamIvApps);
    const upIds = new Set(up.map((u) => u.id));
    const past = interviews.allInterviews(teamIvApps).filter((iv) => !upIds.has(iv.id)).sort((a, b) => b.at.localeCompare(a.at));
    const companyInterviews = interviews.upcoming(totals.withInterviews.filter((a) => companyJobIds.has(a.jobId)));
    // From "What needs you": only the feedback it counted (this person's and nobody's, unless they manage others).
    const ivKey = agencyRoles.can(req.admin, 'candidates.message') ? teamTodo.ivTodoKey(req.query.todo) : '';
    if (ivKey) {
      const scoped = teamIvApps.filter(teamTodo.scopeFor(req.admin, jobs, appOwner));
      const due = ivKey === 'feedback' ? interviews.feedbackDue(scoped) : [];
      const asked = ivKey === 'reschedule' ? interviews.rescheduleAsked(scoped) : [];
      return res.render('admin', { ...locals, rows: asked, past: [], due, companyInterviews: [], ivTodo: teamTodo.IV_TODO[ivKey], ivTodoKey: ivKey, formatIst: interviews.formatIst });
    }
    return res.render('admin', { ...locals, rows: up, past, due: interviews.feedbackDue(teamIvApps), companyInterviews, ivTodo: '', ivTodoKey: '', formatIst: interviews.formatIst });
  }
  if (tab === 'placements') {
    const all = billing.read().map(billing.describe);
    const view = ['awaiting', 'joining', 'guarantee', 'guarantee-ending', 'to-invoice', 'contracts', 'contract-ending', 'timesheets', 'unpaid', 'overdue'].includes(req.query.view) ? req.query.view : '';
    const mineOrOpen = teamTodo.placementScopeFor(req.admin);
    const test = {
      awaiting: (p) => p.status === 'Awaiting joining',
      // From "What needs you": the same placements it counted.
      joining: (p) => teamTodo.joiningUnconfirmed(p) && mineOrOpen(p),
      guarantee: (p) => p.inGuarantee,
      'guarantee-ending': (p) => teamTodo.guaranteeEndingSoon(p) && mineOrOpen(p),
      ...PLACEMENT_MONEY,
      contracts: (p) => p.feeMode === 'monthly',
      timesheets: (p) => teamTimesheets(p).length > 0,
      'contract-ending': (p) => teamTodo.contractEnding(p) && mineOrOpen(p),
    }[view];
    const hired = unplacedHires(applications, new Set(all.map((p) => p.appId)));
    const { rows, pager } = pageOf(test ? all.filter(test) : all);
    return res.render('admin', { ...locals, rows, pager, view, sum: billing.summary(all), statuses: billing.STATUSES, inr: billing.inr, formatYmd: placements.formatYmd, unrecorded: hired, joiningLabel: { joining: teamTodo.JOINING_LABEL, 'guarantee-ending': teamTodo.GUARANTEE_LABEL, timesheets: teamTodo.TIMESHEETS_LABEL, 'contract-ending': teamTodo.CONTRACT_LABEL }[view] || '', joiningHint: { joining: 'Call the candidate or client, then set Joined or Did not join.', 'contract-ending': 'Ask the client whether to extend (change the contract end date), replace the contractor, or let it end (set Contract ended once the last month is billed).', timesheets: 'These clients aren’t on the client portal, so an Admin approves: open Bill a month for the month of the week.' }[view] || 'Call the candidate and the client to check all is well. If they leave, set Left in guarantee and record a replacement.', everyoneJoining: view === 'timesheets' || agencyRoles.can(req.admin, 'workload.view'), clientById: Object.fromEntries(clients.read().map((c) => [c.id, c])), nameById: Object.fromEntries(all.map((p) => [p.id, p.candidateName])), monthLabel: billing.monthLabel });
  }
  if (tab === 'settings') return res.render('admin', { ...locals, rows: [], form: { ...site, jobCategories: jobCategories(), jobLocations: site.jobLocations || DEFAULT_JOB_LOCATIONS }, errors: [], social: SOCIAL, billingForm: placements.billingOf(site), retentionPreview: retentionPreviews(), backups: { status: backups.status(), drill: backups.drillStatus(), list: backups.list(), dir: backups.dir, keep: backups.keep } });
  if (tab === 'hire-requests') {
    const members = team.members();
    const f = enquiryStats.parseFilters(req.query, members.map((m) => m.id));
    const all = readSubmissions('hire-requests');
    const shown = enquiryStats.filter(all, f, { isOverdue: hireOverdue, me: req.admin.id });
    const { rows, pager } = pageOf(shown);
    const stats = enquiryStats.summarise(all, { isOverdue: hireOverdue, period: f.period });
    const today = todayIst();
    const due = all.filter((h) => enquiryStats.dueForFollowUp(h, today)).length;
    const filtered = Boolean(f.q || f.status || f.owner || f.waiting || f.due);
    return res.render('admin', { ...locals, rows, pager, f, stats, today, due, filtered, matching: shown.length, totalRequests: all.length, periods: enquiryStats.PERIODS, formatHours: enquiryStats.formatHours, ownerName: (id) => (members.find((m) => m.id === id) || {}).name || '' });
  }
  if (tab === 'contacts') {
    const status = SUPPORT_STATUSES.includes(req.query.status) ? req.query.status : '';
    const all = readSubmissions('contacts');
    const { rows, pager } = pageOf(status ? all.filter((item) => (item.supportStatus || 'Open') === status) : all);
    return res.render('admin', { ...locals, rows, pager, status, supportStatuses: SUPPORT_STATUSES });
  }
  if (tab === 'talent') {
    const EXPERIENCE = ['Fresher', '0-1 years', '1-3 years', '3-5 years', '5-10 years', '10+ years'];
    const NOTICE = ['Immediate', '15 days', '30 days', '60 days', '90 days'];
    const f = {
      q: String(req.query.q || '').slice(0, 100),
      experience: EXPERIENCE.includes(req.query.experience) ? req.query.experience : '',
      notice: NOTICE.includes(req.query.notice) ? req.query.notice : '',
      status: APP_STATUSES.includes(req.query.status) ? req.query.status : '',
      jobId: String(req.query.job || ''),
    };
    const job = jobs.find((j) => j.id === f.jobId) || null;
    const { rows, pager } = pageOf(searchPool(buildPool(searchableApplications(applications)), { ...f, job }));
    const unread = totals.unreadResumes;
    return res.render('admin', { ...locals, rows, pager, f, unread, matchJob: job, jobOptions: jobs, statuses: APP_STATUSES, experienceOptions: EXPERIENCE, noticeOptions: NOTICE });
  }
  const { rows, pager } = pageOf(readSubmissions(tab));
  res.render('admin', { ...locals, rows, pager });
});

// ----- dashboard -----
const DAY_MS = 86400000;
// Day buckets follow India time so "today" matches the recruiters' calendar.
const dayKey = (d) => istDay(d);

// Jobs a company runs itself, and the applications with interviews on the jobs the team runs.
const companyJobIdSet = () => new Set(jobs.filter((j) => hiring.selfManaged(j)).map((j) => j.id));
const teamInterviewApps = (totals, ids = companyJobIdSet()) => totals.withInterviews.filter((a) => !ids.has(a.jobId));
// Hires on jobs the team runs with no placement recorded are never invoiced:
// the Hired tile and the Placements tab say so (the same people "What needs you" counts).
function unplacedHires(applications, placed = new Set(billing.read().map((p) => p.appId))) {
  const companyIds = companyJobIdSet();
  return applications.filter((a) => a.status === 'Hired' && !a.duplicateOf && !a.withdrawnAt && !companyIds.has(a.jobId) && !placed.has(a.id));
}
// The Placements tab's money filters, shared with "What needs you" so both list the same ones.
// Contract timesheets the team approves: clients not on the portal can't, so an Admin does (timesheets.js).
const clientOnPortal = (p) => Boolean(p.employerId) && clients.read().some((c) => c.id === p.employerId && c.active);
const teamTimesheets = (p) => (p.feeMode === 'monthly' && !clientOnPortal(p) ? (p.timesheets || []).filter((t) => t.status === 'Submitted') : []);
// One entry per placement with some waiting: how many, and the month of the oldest (for Bill a month).
const timesheetsToApprove = (list) => list.map((p) => ({ p, waiting: teamTimesheets(p) })).filter((x) => x.waiting.length)
  .map(({ p, waiting }) => ({ id: p.id, count: waiting.length, month: waiting.map((t) => t.week).sort()[0].slice(0, 7) }));
const PLACEMENT_MONEY = {
  'to-invoice': (p) => billing.needsInvoice(p),
  unpaid: (p) => p.invoices.some((x) => ['Unpaid', 'Part paid'].includes(x.inv.status)),
  overdue: (p) => p.invoices.some((x) => x.overdue),
};
// The team's "What needs you" for one person (dashboard and the morning email).
function teamTodoFor(user, applications = db.snapshot('applications'), now = Date.now()) {
  return teamTodo.build({ user, apps: applications, jobs, ownerOf: appOwner, tabs: tabsFor(user), enquiries: readSubmissions('hire-requests').filter(hireOverdue), placed: new Set(billing.read().map((p) => p.appId)), placements: billing.read().map(billing.describe), money: placementMoney(), timesheets: timesheetsToApprove(billing.read()), now });
}
// The list for a team member who asked for the morning email, or null when there is nothing (or they left).
function teamTodoForRecipient(userId, now = Date.now()) {
  const u = team.byId(userId);
  if (!u || u.active === false) return null;
  const todo = teamTodoFor(u, db.snapshot('applications'), now);
  return todo.items.length ? { company: site.name, items: todo.items } : null;
}
// The morning email switch (collection todo-emails, shared with company people: team records carry as: 'team').
const teamTodoEmailOn = (userId) => readSubmissions('todo-emails').some((s) => s.as === 'team' && s.userId === userId);
app.post('/admin/todo-email', adminAuth, limit('team-todo-email', 20), sameOrigin, (req, res) => {
  const on = req.body.email === 'on';
  const rest = readSubmissions('todo-emails').filter((s) => !(s.as === 'team' && s.userId === req.admin.id));
  writeSubmissions('todo-emails', on ? [{ id: `te-${crypto.randomUUID()}`, as: 'team', userId: req.admin.id, createdAt: new Date().toISOString() }, ...rest] : rest);
  res.redirect(303, `/admin?msg=${encodeURIComponent(on ? 'You will get this list by email each morning when something is waiting.' : 'The morning email is off.')}#todo`);
});

function placementMoney() {
  const all = billing.read().map(billing.describe);
  return { toInvoice: all.filter(PLACEMENT_MONEY['to-invoice']), overdue: all.filter(PLACEMENT_MONEY.overdue) };
}
function hiredNote(applications) {
  const n = unplacedHires(applications).length;
  return n ? `${n} without a placement` : 'placements';
}
function buildDashboard(applications, user, totals = appTotals(applications)) {
  const hires = readSubmissions('hire-requests');
  const contacts = readSubmissions('contacts');
  const alerts = readSubmissions('job-alerts');
  const weekAgo = Date.now() - 7 * DAY_MS;
  const lastWeek = (list) => list.filter((s) => new Date(s.createdAt) >= weekAgo).length;
  const statusOf = (a) => a.status || 'New';

  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * DAY_MS);
    days.push({ key: dayKey(d), label: d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }), count: 0 });
  }
  for (const d of days) d.count = totals.byDay[d.key] || 0;

  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const topJobs = Object.entries(totals.perJob)
    .map(([id, count]) => ({ id, count, job: jobById.get(id) }))
    .filter((t) => t.job)
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  // Each list is newest first, so the newest few of each are enough.
  const newestOf = (list) => list.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 8);
  const recent = [
    ...newestOf(applications.slice(0, 200)).map((s) => ({ at: s.createdAt, kind: 'Application', text: `${s.name} applied for ${s.jobTitle}`, tab: 'applications' })),
    ...hires.map((s) => ({ at: s.createdAt, kind: 'Hiring request', text: `${s.company} needs ${s.roles}`, tab: 'hire-requests' })),
    ...contacts.map((s) => ({ at: s.createdAt, kind: 'Message', text: `${s.name}: ${s.subject || s.message}`, tab: 'contacts' })),
    ...alerts.filter((s) => s.confirmed).map((s) => ({ at: s.confirmedAt || s.createdAt, kind: 'Job alert', text: `${s.email} subscribed`, tab: 'job-alerts' })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 8);

  const money = billing.summary();
  const isAdmin = user.role === 'Admin';
  const mine = applications.filter((a) => appOwner(a) === user.id && !['Hired', 'Rejected'].includes(statusOf(a)));
  return {
    kpis: [
      ...(isAdmin ? [] : [{ label: 'My candidates', value: mine.length, note: `${mine.filter((a) => statusOf(a) === 'New').length} new to review`, tab: 'applications&owner=me' }]),
      { label: 'Open jobs', value: openJobs().length, note: jobs.some(isStaleJob) ? `${jobs.filter(isStaleJob).length} open ${STALE_JOB_DAYS}+ days` : `${jobs.length - openJobs().length} closed`, tab: 'jobs', alert: jobs.some(isStaleJob) },
      { label: 'Applications', value: totals.total, note: `+${totals.since(weekAgo)} this week`, tab: 'applications' },
      { label: 'In progress', value: ['Screening', 'Shortlisted', 'Interview', 'Offered', 'On hold'].reduce((n, s) => n + totals.count(s), 0), note: `${totals.count('New')} new to review`, tab: 'applications' },
      { label: 'Hired', value: totals.count('Hired'), note: hiredNote(applications), tab: 'applications' },
      { label: 'Hiring requests', value: hires.length, note: `+${lastWeek(hires)} this week`, tab: 'hire-requests' },
      { label: 'Alert subscribers', value: alerts.filter((a) => a.confirmed).length, note: `${alerts.filter((a) => !a.confirmed).length} unconfirmed`, tab: 'job-alerts' },
      ...(!isAdmin ? [] : [{ label: `Billed FY ${money.fy}`, value: money.billedFy, display: billing.inr(money.billedFy), note: `${money.toInvoice} placement${money.toInvoice === 1 ? '' : 's'} to invoice`, tab: 'placements' },
      { label: 'Outstanding', value: money.outstanding, display: billing.inr(money.outstanding), note: money.overdueCount ? `${money.overdueCount} overdue` : `${money.unpaidCount} unpaid invoice${money.unpaidCount === 1 ? '' : 's'}`, tab: 'placements&view=unpaid', alert: money.overdueCount > 0 }]),
    ],
    // Recruiters see joinings, guarantees and replacements, not money.
    followUps: billing.followUps().filter((f) => isAdmin || ['Joining', 'Confirm joining', 'Guarantee ends', 'Find replacement'].includes(f.kind)),
    days,
    funnel: APP_STATUSES.map((s) => ({ status: s, count: totals.count(s) })),
    topJobs,
    recent,
    interviews: interviews.upcoming(teamInterviewApps(totals), 5),
    feedbackDue: interviews.feedbackDue(teamInterviewApps(totals)).slice(0, 5),
  };
}

// ----- jobs -----
function parseJob(body) {
  const data = clean(body, ['title', 'company', 'location', 'mode', 'type', 'category', 'experience', 'salary', 'payNote', 'education', 'schedule', 'shift', 'hours', 'openings', 'address', 'area', 'eligibility', 'mustHave', 'physical', 'skills', 'description', 'responsibilities', 'qualifications', 'benefits', 'status', 'overtime', 'workerCosts']);
  const errors = [];
  for (const f of ['title', 'company', 'location', 'category', 'description']) if (!data[f]) errors.push(`${f} is required`);
  if (data.category && !jobCategories().includes(data.category)) errors.push('pick a category from the list (add new ones in Settings)');
  if (data.location && !jobLocations().includes(data.location)) errors.push('pick a location from the list (add new ones in Settings)');
  if (!modes.includes(data.mode)) errors.push('work mode is invalid');
  if (!JOB_TYPES.includes(data.type)) errors.push('job type is invalid');
  // Pay as numbers. A plain salary text (older forms, imports) is still read.
  const typedPay = ['salaryMin', 'salaryMax'].some((k) => String(body[k] ?? '').trim());
  const parsed = typedPay ? search.parsePayFields(body) : { pay: data.salary ? search.payFromText(data.salary) : null, errors: [] };
  errors.push(...parsed.errors);
  const payNote = typedPay || !data.salary || parsed.pay ? data.payNote.slice(0, 120) : data.salary.slice(0, 120);
  const lines = (s) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 20);
  const closesOn = String(body.closesOn || '').trim();
  if (closesOn && (!/^\d{4}-\d{2}-\d{2}$/.test(closesOn) || Number.isNaN(Date.parse(closesOn)))) errors.push('closing date is invalid');
  else if (closesOn && data.status !== 'closed' && closesOn < todayIst()) errors.push('closing date is in the past (pick a later date, or leave it blank to keep the job open)');
  if (data.shift && !SHIFTS.includes(data.shift)) errors.push(`shift must be one of: ${SHIFTS.join(', ')}`);
  if (data.openings && !(/^\d{1,4}$/.test(data.openings) && Number(data.openings) >= 1)) errors.push('number of openings must be a whole number from 1 to 9999');
  const walkIn = ['1', 'on', 'true'].includes(String(body.walkIn ?? ''));
  if (walkIn && !data.address) errors.push('add the workplace address for walk-in interviews');
  const needs = jobNeeds.parse(body, { walkIn, today: todayIst(), closed: data.status === 'closed' });
  errors.push(...needs.errors);
  const extras = jobNeeds.parseExtras(body);
  errors.push(...extras.errors);
  const questions = screening.parse(body);
  errors.push(...questions.errors);
  const job = {
    title: data.title,
    company: data.company,
    location: data.location,
    mode: data.mode,
    type: data.type,
    category: data.category,
    // Empty means "from the category", so re-categorising a job moves it too.
    work: WORK_KEYS.includes(body.work) ? body.work : '',
    // Empty means "from the kind of work": required for office jobs, optional otherwise.
    resume: RESUME_OPTIONS.includes(body.resume) ? body.resume : '',
    experience: data.experience,
    pay: parsed.pay,
    payNote,
    salary: !typedPay && data.salary && parsed.pay ? data.salary : salaryText(parsed.pay, payNote),
    education: data.education.slice(0, 200),
    schedule: data.schedule.slice(0, 200),
    shift: data.shift,
    hours: data.hours.slice(0, 120),
    // Overtime (when and how it is paid) and anything the worker pays for
    // (uniform, tools, food, a room), stated up front.
    overtime: data.overtime.slice(0, 200),
    workerCosts: data.workerCosts.slice(0, 300),
    openings: data.openings ? Number(data.openings) : null,
    address: data.address.slice(0, 300),
    // The area or locality (geo.js areaOf matches it to a listed area).
    area: data.area.slice(0, 60),
    walkIn,
    walkInFrom: needs.walkInFrom,
    walkInTo: needs.walkInTo,
    walkInTime: needs.walkInTime,
    walkInContact: needs.walkInContact,
    english: needs.english,
    // Minimum education from the list, and perks ticked (job-needs.js).
    minEducation: extras.minEducation,
    perks: extras.perks,
    bring: extras.bring,
    // Asked when someone applies (screening.js).
    screeningQuestions: questions.questions,
    eligibility: lines(data.eligibility),
    // Must-haves shown apart from the match score: licences or certificates
    // the work legally or practically needs, starting straight away, and
    // physical demands that are genuinely part of the job.
    mustHave: lines(data.mustHave).slice(0, 10).map((x) => x.slice(0, 80)),
    immediate: ['1', 'on', 'true'].includes(String(body.immediate ?? '')),
    physical: data.physical.slice(0, 200),
    qualifications: lines(data.qualifications),
    benefits: lines(data.benefits),
    skills: data.skills.split(',').map((s) => s.trim()).filter(Boolean),
    description: data.description,
    responsibilities: data.responsibilities.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    status: data.status === 'closed' ? 'closed' : 'open',
    closesOn: closesOn || null,
    employerId: clients.read().some((c) => c.id === body.employerId) ? body.employerId : '',
    ownerId: validOwner(String(body.ownerId || '')),
  };
  // Shown back on the form when there are errors.
  if (errors.length) job.payForm = { salaryMin: String(body.salaryMin ?? ''), salaryMax: String(body.salaryMax ?? ''), salaryPeriod: String(body.salaryPeriod ?? '') };
  return { job, errors };
}

const alertedNote = (n) => (n ? ` · job alert sent to ${n} subscriber${n === 1 ? '' : 's'}` : '');

function nextJobId() {
  const max = jobs.reduce((n, j) => Math.max(n, Number((j.id.match(/^hr-(\d+)$/) || [])[1]) || 0), 100);
  return `hr-${max + 1}`;
}

const jobFormLocals = (job, errors) => ({
  title: job.id ? 'Edit job' : 'Post a job', page: 'admin', job, errors, modes, jobTypes: JOB_TYPES, jobCategories: jobCategories(), categoryGroups: groupCategories(jobCategories()), workKinds: WORK_KINDS, jobLocations: jobLocations(), clientOptions: clients.read(), members: team.members(),
});

// Fill the job form from a pasted job post (job-parse.js). Nothing is saved.
app.post('/admin/jobs/parse', adminAuth, limit('job-parse', 60), sameOrigin, (req, res) => {
  const text = String((req.body || {}).text || '');
  if (!text.trim()) return res.status(400).json({ ok: false, errors: ['paste the job post first'] });
  if (text.length > jobParse.MAX_TEXT) return res.status(400).json({ ok: false, errors: [`the job post is too long: paste up to ${jobParse.MAX_TEXT.toLocaleString('en-IN')} characters`] });
  res.json({ ok: true, ...jobParse.parseJobPost(text, { cities: jobLocations(), categories: jobCategories() }) });
});

app.get('/admin/jobs/new', adminAuth, (req, res) =>
  res.render('admin-job', jobFormLocals({ mode: 'On-site', type: 'Full-time', status: 'open', skills: [], responsibilities: [], ownerId: req.admin.id }, []))
);

app.get('/admin/jobs/:id/edit', adminAuth, (req, res, next) => {
  const job = jobs.find((j) => j.id === req.params.id);
  if (!job) return next();
  res.render('admin-job', jobFormLocals(job, []));
});

app.post('/admin/jobs', adminAuth, sameOrigin, (req, res) => {
  const { job, errors } = parseJob(req.body);
  job.verifiedByHireriv = !job.employerId && req.body.verifiedByHireriv === '1';
  if (job.status === 'open' && !verifiedVacancy(job)) errors.push('Select a verified employer or confirm that Hireriv verified the employer and vacancy');
  if (errors.length) return res.status(400).render('admin-job', jobFormLocals(job, errors));
  const created = { id: nextJobId(), ...job, posted: todayIst() };
  jobs.push(created);
  const alerted = sendJobAlerts(created);
  saveJobs();
  res.redirect(adminUrl('jobs', `Posted "${created.title}"${alertedNote(alerted)}`));
});

app.post('/admin/jobs/:id', adminAuth, sameOrigin, (req, res, next) => {
  const existing = jobs.find((j) => j.id === req.params.id);
  if (!existing) return next();
  const { job, errors } = parseJob(req.body);
  job.verifiedByHireriv = !job.employerId && req.body.verifiedByHireriv === '1';
  if (job.status === 'open' && !verifiedVacancy(job)) errors.push('Select a verified employer or confirm that Hireriv verified the employer and vacancy');
  if (errors.length) return res.status(400).render('admin-job', jobFormLocals({ ...job, id: existing.id }, errors));
  Object.assign(existing, job, { sample: false }); // edited by the team, so a real job now
  if (existing.status === 'open') delete existing.closedReason;
  const alerted = sendJobAlerts(existing);
  saveJobs();
  res.redirect(adminUrl('jobs', `Saved "${existing.title}"${alertedNote(alerted)}`));
});

app.post('/admin/jobs/:id/toggle', adminAuth, sameOrigin, (req, res, next) => {
  const job = jobs.find((j) => j.id === req.params.id);
  if (!job) return next();
  // Restricted or removed by trust & safety: changed only from its case or an appeal.
  if (job.moderation && job.moderation.locked) return res.redirect(adminUrl('jobs', `"${job.title}" was ${job.moderation.state === 'removed' ? 'removed' : 'restricted'} by trust & safety: change it from Job moderation`));
  // Drafts and jobs waiting for review go live through approval, not here.
  if (['draft', 'pending', 'rejected'].includes(job.status)) return res.redirect(adminUrl('jobs', `"${job.title}" is ${job.status === 'pending' ? 'waiting for review: approve or send it back' : 'not published yet'}`));
  if (job.status !== 'open' && (isSample(job) || !verifiedVacancy(job))) return res.redirect(adminUrl('jobs', 'Verify the employer and vacancy before reopening this job'));
  job.status = job.status === 'open' ? 'closed' : 'open';
  if (job.status === 'open') delete job.pausedAt;
  // Reopening a job whose closing date has passed would close it again at once.
  const clearedDate = job.status === 'open' && job.closesOn && job.closesOn < todayIst();
  if (clearedDate) job.closesOn = null;
  if (job.status === 'open') delete job.closedReason;
  const alerted = sendJobAlerts(job);
  saveJobs();
  res.redirect(adminUrl('jobs', `${job.status === 'open' ? 'Reopened' : 'Closed'} "${job.title}"${clearedDate ? ' and removed its past closing date (set a new one with Edit)' : ''}${alertedNote(alerted)}`));
});

app.post('/admin/jobs/:id/delete', adminAuth, requireAdmin, sameOrigin, (req, res, next) => {
  const job = jobs.find((j) => j.id === req.params.id);
  if (!job) return next();
  jobs = jobs.filter((j) => j !== job);
  saveJobs();
  jobTranslations.removeFor(job.id);
  res.redirect(adminUrl('jobs', `Deleted "${job.title}"`));
});

// ----- site settings -----
// `site` is shared by every view (app.locals) and the mailer, so it is updated in place.
app.post('/admin/settings', adminAuth, requireAdmin, sameOrigin, (req, res) => {
  const { settings, errors } = parseSettings(req.body, site);
  // Matching weights, when the form includes them (older forms keep the current ones).
  if (req.body.match_skills !== undefined) {
    const w = jobMatch.parseWeights(Object.fromEntries(jobMatch.FACTORS.map((f) => [f.key, req.body[`match_${f.key}`]])));
    errors.push(...w.errors);
    settings.matchWeights = w.weights;
  }
  if (errors.length) {
    return res.status(400).render('admin', { title: 'Admin', page: 'admin', tab: 'settings', tabs: tabsFor(req.admin), counts: {}, members: team.members(), memberName: {}, status: '', msg: '', rows: [], form: settings, errors, social: SOCIAL, retentionPreview: retentionPreviews(), backups: { status: backups.status(), drill: backups.drillStatus(), list: backups.list(), dir: backups.dir, keep: backups.keep }, billingForm: Object.fromEntries(Object.entries(placements.billingOf(settings)).map(([k, v]) => [k, Number.isNaN(v) ? '' : v])) });
  }
  const retentionChanged = settings.retentionMonths !== (site.retentionMonths || 0);
  const weightsChanged = JSON.stringify(jobMatch.weightsOf(settings)) !== JSON.stringify(jobMatch.weightsOf(site));
  Object.assign(site, settings);
  if (weightsChanged) team.log(req.admin, `Changed job matching weights: ${jobMatch.FACTORS.map((f) => `${f.label} ${site.matchWeights[f.key]}%`).join(', ')}`);
  saveSite();
  if (retentionChanged) team.log(req.admin, site.retentionMonths ? `Turned on data retention: ${site.retentionMonths} months` : 'Turned off data retention');
  const cleaned = retentionChanged && site.retentionMonths ? retention.run() : null;
  res.redirect(adminUrl('settings', `Settings saved. The website is updated.${cleaned ? ` Data retention removed ${cleaned.candidates} candidate${cleaned.candidates === 1 ? '' : 's'}, ${cleaned.messages} message${cleaned.messages === 1 ? '' : 's'} and ${cleaned.requests} hiring request${cleaned.requests === 1 ? '' : 's'}.` : ''}`));
});

// What each retention period would delete today, shown next to the choice.
const retentionPreviews = () => Object.fromEntries(retentionModule.PERIODS.filter(Boolean).map((m) => [m, retention.preview(m)]));

// ----- blog -----
const postFormLocals = (post, errors) => ({ title: post.slug && post._editing ? 'Edit article' : 'Write an article', page: 'admin', post, errors });

app.get('/admin/blog/new', adminAuth, (req, res) =>
  res.render('admin-post', postFormLocals({ date: todayIst(), status: 'published', body: [] }, []))
);

app.get('/admin/blog/:slug/edit', adminAuth, (req, res, next) => {
  const post = posts.find((p) => p.slug === req.params.slug);
  if (!post) return next();
  res.render('admin-post', postFormLocals({ ...post, _editing: post.slug }, []));
});

app.post('/admin/blog', adminAuth, sameOrigin, (req, res) => {
  const { post, errors } = parsePost(req.body, posts, null);
  if (errors.length) return res.status(400).render('admin-post', postFormLocals(post, errors));
  posts.push(post);
  savePosts();
  res.redirect(adminUrl('blog', `${post.status === 'draft' ? 'Saved draft' : 'Published'} "${post.title}"`));
});

app.post('/admin/blog/:slug', adminAuth, sameOrigin, (req, res, next) => {
  const existing = posts.find((p) => p.slug === req.params.slug);
  if (!existing) return next();
  const { post, errors } = parsePost(req.body, posts, existing.slug);
  if (errors.length) return res.status(400).render('admin-post', postFormLocals({ ...post, _editing: existing.slug }, errors));
  Object.assign(existing, post);
  savePosts();
  res.redirect(adminUrl('blog', `Saved "${existing.title}"`));
});

app.post('/admin/blog/:slug/delete', adminAuth, requireAdmin, sameOrigin, (req, res, next) => {
  const i = posts.findIndex((p) => p.slug === req.params.slug);
  if (i === -1) return next();
  const [removed] = posts.splice(i, 1);
  savePosts();
  res.redirect(adminUrl('blog', `Deleted "${removed.title}"`));
});

// ----- submissions -----
// One application for the team, with its messages (messages.js). Jobs a
// company runs itself belong to that company: the team can read, not write.
// The jobs the team runs that it can point someone to, and what it already sent.
const teamInviteState = (req, t) => {
  if (t.employerRuns || t.a.withdrawnAt || !agencyRoles.can(req.admin, 'candidates.message')) return null;
  return applicantInvites.stateOf({
    a: t.a, applications: t.list, invites: readSubmissions('candidate-invites').filter((i) => i.byTeam), allJobs: jobs, jobPath, perDay: applicantInvites.TEAM_INVITES_PER_DAY,
    targets: jobs.filter((j) => !hiring.selfManaged(j) && isLive(j) && !isSample(j)),
  });
};
const teamApplication = (req) => {
  const list = readSubmissions('applications');
  const a = list.find((x) => x.id === req.params.id && !x.duplicateOf);
  if (!a) return null;
  const job = jobs.find((j) => j.id === a.jobId) || null;
  return { list, a, job, employerRuns: hiring.selfManaged(job) };
};
app.get('/admin/applications/:id', adminAuth, (req, res, next) => {
  const t = teamApplication(req);
  if (!t) return next();
  if (!t.employerRuns && messages.markRead(t.a, 'hiring')) writeSubmissions('applications', t.list);
  // Saved replies; the company is never the client here, whose name may be confidential.
  const replies = messageTemplatesDesk.teamList();
  const used = replies.find((x) => x.id === req.query.use);
  res.render('admin-application', {
    replies, used: used ? used.id : '', prefill: used && !t.a.withdrawnAt ? messageTemplates.fill(used.text, { name: t.a.name, job: t.a.jobTitle, company: site.name }) : '',
    title: `${t.a.name} · Application`, page: 'admin', a: t.a, job: t.job, employerRuns: t.employerRuns, timeline: history.timeline(t.a),
    canMessage: agencyRoles.can(req.admin, 'candidates.message'), otherJobs: teamInviteState(req, t), msg: String(req.query.msg || ''), nowMs: Date.now(), today: todayIst(),
    placement: t.employerRuns ? null : billing.read().find((p) => p.appId === t.a.id) || null,
  });
});
// Invite someone who applied to apply for another job the team runs. They decide.
app.post('/admin/applications/:id/invite', adminAuth, limit('candidate-invite', 60), sameOrigin, (req, res, next) => {
  const t = teamApplication(req);
  if (!t) return next();
  const { a } = t;
  if (!agencyRoles.can(req.admin, 'candidates.message')) return res.status(403).render('thanks', { title: 'Not part of your role', page: '', ok: false, message: 'Your role does not include writing to candidates.' });
  const back = (m) => res.redirect(303, `/admin/applications/${a.id}?msg=${encodeURIComponent(m)}#other-jobs`);
  if (t.employerRuns) return back('Not sent: this company runs its own hiring for this job.');
  const state = teamInviteState(req, t);
  if (!state) return back('Not sent: the candidate withdrew this application.');
  if (!state.reachable) return back('Not sent: there is no email address for them. Call or WhatsApp them the job link instead.');
  const target = state.jobs.find((j) => j.id === String(req.body.jobId || ''));
  if (!target) {
    const was = state.invited.find((i) => i.jobId === req.body.jobId);
    return back(was ? `Already invited to apply for ${was.title}.` : "Not sent: pick an open job the team runs that they haven't applied for.");
  }
  if (!state.left) return back(`Not sent: the team can send up to ${state.perDay} invitations a day.`);
  const job = jobs.find((j) => j.id === target.id);
  saveSubmission('candidate-invites', { byTeam: true, applicationId: a.id, email: applicantInvites.lower(a.email), jobId: job.id, fromJobId: a.jobId, invitedBy: req.admin.id });
  team.log(req.admin, 'Invited a candidate to apply for another job', `${a.name} (${a.jobTitle} to ${job.title})`);
  events.applicantInvite(a, job, { team: true });
  back(`Invitation sent for ${job.title}. ${String(a.name).split(' ')[0]} decides whether to apply.`);
});

// Answers to the job's questions for someone who didn't fill in the form: they
// applied on WhatsApp or were added by hand. Marked as recorded by the team, and
// never over what a candidate answered themselves.
app.post('/admin/applications/:id/answers', adminAuth, limit('team-messages', 60), sameOrigin, (req, res, next) => {
  const t = teamApplication(req);
  if (!t) return next();
  const { a, job } = t;
  if (!agencyRoles.can(req.admin, 'candidates.message')) return res.status(403).render('thanks', { title: 'Not part of your role', page: '', ok: false, message: 'Your role does not include this.' });
  const back = (m) => res.redirect(303, `/admin/applications/${a.id}?msg=${encodeURIComponent(m)}`);
  if (t.employerRuns) return back('Not saved: this company runs its own hiring for this job.');
  if (a.withdrawnAt) return back('Not saved: the candidate withdrew this application.');
  if (!screening.hasQuestions(job)) return back('Not saved: this job has no questions.');
  if (screening.answersOf(a).length && !a.screeningRecordedBy) return back('Not saved: the candidate answered these themselves.');
  const asked = screening.answersFrom(job, req.body);
  if (asked.errors.length) return back(`Not saved: ${asked.errors[0]}.`);
  a.screening = asked.answers;
  a.screeningRecordedBy = { by: req.admin.name, userId: req.admin.id, at: new Date().toISOString() };
  writeSubmissions('applications', t.list);
  team.log(req.admin, "Recorded answers to a job's questions", `${a.name} (${a.jobTitle})`);
  back('Answers saved.');
});

app.post('/admin/applications/:id/messages', adminAuth, limit('team-messages', 60), sameOrigin, (req, res, next) => {
  const t = teamApplication(req);
  if (!t) return next();
  const { a, job } = t;
  if (!agencyRoles.can(req.admin, 'candidates.message')) return res.status(403).render('thanks', { title: 'Not part of your role', page: '', ok: false, message: 'Your role does not include writing to candidates.' });
  const back = (m) => res.redirect(303, `/admin/applications/${a.id}?msg=${encodeURIComponent(m)}#messages`);
  if (t.employerRuns) return back('Not sent: this company runs its own hiring for this job.');
  if (!identity.realEmail(a.email)) return back('Not sent: there is no email address, so they cannot read messages. Call them instead.');
  const ok = messages.check(a, req.body.text, 'team');
  if (ok.error) return back(`Not sent: ${ok.error}.`);
  const m = messages.add(a, { from: 'team', by: `${req.admin.name}, ${site.name}`, userId: req.admin.id, text: ok.text });
  writeSubmissions('applications', t.list);
  team.log(req.admin, 'Sent a message to a candidate', `${a.name} (${a.jobTitle})`);
  events.messageToCandidate(a, job, m);
  back(`Message sent to ${String(a.name).split(' ')[0]}.`);
});

app.post('/admin/applications/:id/status', adminAuth, sameOrigin, (req, res, next) => {
  const list = readSubmissions('applications');
  const entry = list.find((a) => a.id === req.params.id);
  if (!entry) return next();
  const { status, notes, notify, ownerId } = clean(req.body, ['status', 'notes', 'notify', 'ownerId']);
  if (!APP_STATUSES.includes(status)) return res.status(400).send('Invalid status');
  const why = rejectReasons.parse(status === 'Rejected' ? req.body.rejectReason : '');
  if (why.error) return res.status(400).send('Choose a reason from the list');
  const changed = history.moveStage(entry, status, req.admin.name, undefined, { actor: 'team', userId: req.admin.id, ...(why.key ? { rejectReason: why.key } : {}) });
  Object.assign(entry, { notes, updatedAt: new Date().toISOString() });
  // "job" means follow the job's owner; otherwise a named team member.
  const before = entry.ownerId || '';
  if (ownerId !== undefined && req.body.ownerId !== undefined) entry.ownerId = ownerId === 'job' ? '' : validOwner(ownerId) || entry.ownerId || '';
  let emailed = false;
  db.transaction(() => {
    // Email the candidate only on a real stage change the recruiter opted into.
    emailed = changed && notify === '1' && events.statusEmail(entry);
    if (emailed) entry.lastEmailedStatus = status;
    writeSubmissions('applications', list);
    const job = jobs.find((j) => j.id === entry.jobId);
    if (job && entry.ownerId && entry.ownerId !== before) events.assigned(entry, job, entry.ownerId, req.admin.id);
  });
  const back = req.body.filter && APP_STATUSES.includes(req.body.filter) ? `&status=${encodeURIComponent(req.body.filter)}` : '';
  const jobFilter = req.body.jobFilter && req.body.jobFilter === entry.jobId && jobWithId(entry.jobId) ? `&jobId=${encodeURIComponent(entry.jobId)}` : '';
  res.redirect(adminUrl('applications', `${entry.name} moved to ${status}${emailed ? ' (candidate emailed)' : ''}`) + back + jobFilter);
});

// Hiring requests: the team records where each one is (New → Contacted →
// Requirement received → Candidates shared → Closed) and who owns it.
app.post('/admin/hire-requests/:id/follow-up', adminAuth, sameOrigin, (req, res, next) => {
  const status = String(req.body.followUp || '');
  if (!HIRE_FOLLOW_UPS.includes(status)) return res.redirect(adminUrl('hire-requests', 'Choose a follow-up status from the list'));
  const ownerId = req.body.ownerId === undefined ? undefined : String(req.body.ownerId);
  const date = req.body.nextFollowUpOn;
  if (date !== undefined && date !== '' && (typeof date !== 'string' || !enquiryStats.validFollowUpDay(date))) return res.redirect(adminUrl('hire-requests', 'Enter a valid next follow-up date'));
  if (ownerId && !team.members().some((m) => m.id === ownerId && m.active !== false)) return res.redirect(adminUrl('hire-requests', 'Choose a lead owner from the team'));
  const list = readSubmissions('hire-requests');
  const entry = list.find((s) => s.id === req.params.id);
  if (!entry) return next();
  const done = [];
  const nextDate = status === 'Closed' ? '' : date;
  if (nextDate !== undefined && (entry.nextFollowUpOn || '') !== nextDate) {
    entry.nextFollowUpOn = nextDate || null;
    done.push(nextDate ? `next follow-up ${nextDate}` : 'next follow-up cleared');
  }
  if (entry.followUp !== status) {
    // The first move out of "New" is the first contact: used for response times.
    if ((entry.followUp || 'New') === 'New' && status !== 'New' && !entry.contactedAt) entry.contactedAt = new Date().toISOString();
    entry.followUp = status;
    entry.followUpAt = new Date().toISOString();
    entry.followUpBy = req.admin.name || req.admin.email || '';
    done.push(status);
  }
  if (ownerId !== undefined && (entry.ownerId || '') !== ownerId) {
    entry.ownerId = ownerId || null;
    const owner = ownerId && team.members().find((m) => m.id === ownerId);
    done.push(owner ? `owner ${owner.name}` : 'no owner');
    if (owner && owner.id !== req.admin.id) events.hireRequestAssigned(entry, owner.id);
  }
  if (done.length) {
    writeSubmissions('hire-requests', list);
    team.log(req.admin, `Hiring request from ${entry.company}: ${done.join(', ')}`);
  }
  res.redirect(adminUrl('hire-requests', `${entry.company}: ${done.join(', ') || 'no change'}`));
});

app.post('/admin/contacts/:id/status', adminAuth, sameOrigin, (req, res, next) => {
  const { status, filter: view } = req.body || {};
  if (!SUPPORT_STATUSES.includes(status)) return res.status(400).send('Choose a support status from the list');
  const entry = db.where('contacts', 'id', req.params.id, { limit: 1 })[0];
  if (!entry) return next();
  if ((entry.supportStatus || 'Open') !== status) {
    Object.assign(entry, { supportStatus: status, supportUpdatedAt: new Date().toISOString(), supportUpdatedBy: req.admin.id });
    db.transaction(() => {
      db.update('contacts', entry);
      team.log(req.admin, 'Support request status updated', `${entry.id}: ${status}`);
    });
  }
  const filter = SUPPORT_STATUSES.includes(view) ? '&status=' + encodeURIComponent(view) : '';
  res.redirect(adminUrl('contacts', 'Support request saved') + filter);
});
// Email the signed-in team member this week's enquiry summary now.
app.post('/admin/hire-requests/summary', adminAuth, sameOrigin, limit('lead-summary', 5, 60 * 60 * 1000), (req, res) => {
  const sent = events.leadSummaryNow(req.admin.id, hireOverdue);
  res.redirect(adminUrl('hire-requests', sent ? `The summary is on its way to ${req.admin.email}` : 'Add an email address to your team account to receive the summary'));
});
app.get('/admin/hire-requests/jd/:file', adminAuth, (req, res) => {
  if (!downloadLinks.valid(req)) return linkExpired(res, '/admin?tab=hire-requests');
  const file = path.basename(req.params.file);
  if (!readSubmissions('hire-requests').some((h) => h.jd === file)) return res.status(404).render('404', { title: 'Page not found', page: '', noindex: true });
  vault.send(res, path.join(UPLOADS_DIR, file), file, 'Job description');
});

app.post('/admin/:type/:id/delete', adminAuth, requireAdmin, sameOrigin, (req, res, next) => {
  const { type, id } = req.params;
  if (!FORM_TYPES.includes(type)) return next();
  const list = readSubmissions(type);
  const entry = list.find((s) => s.id === id);
  if (!entry) return next();
  writeSubmissions(type, list.filter((s) => s !== entry));
  for (const k of ['resume', 'jd']) if (entry[k]) fs.unlink(path.join(UPLOADS_DIR, path.basename(entry[k])), () => {});
  res.redirect(adminUrl(type, 'Deleted 1 entry'));
});

// Full database snapshot (VACUUM INTO) for backups; safe while the site runs.
// A second Admin approves bulk exports when the owner turns it on (export-approval.js).
const govJobs = require('./gov-jobs').register(app, { db, team, adminAuth, requireAdmin, sameOrigin, limit, site });
const clientLogos = require('./client-logos').register(app, { db, team, adminAuth, requireAdmin, sameOrigin, limit });
app.locals.clientLogos = () => clientLogos.list();
app.locals.clientLogoLimits = { max: clientLogos.MAX_LOGOS, kb: clientLogos.MAX_BYTES / 1024 };
app.locals.govNoticesLive = () => govJobs.live().length;
require('./campaigns').register(app, { db, team, adminAuth, requireAdmin, requireConfirmed, sameOrigin, limit, privacy, notify, mailer, site, baseUrl: BASE_URL, readSubmissions, realContact: app.locals.realContact, ops });
const exportApproval = require('./export-approval').register(app, { db, team, adminAuth, requireAdmin, requireConfirmed, sameOrigin, limit, events: () => events, security });
app.get('/admin/backup', adminAuth, requireAdmin, requireConfirmed, exportApproval.requireApproval('Full database'), security.bulkExport('Full database'), (req, res) => {
  team.log(req.admin, 'Downloaded the database');
  const file = path.join(require('os').tmpdir(), `hireriv-backup-${Date.now()}.db`);
  db.backupTo(file);
  res.download(file, `hireriv-${new Date().toISOString().slice(0, 10)}.db`, () => fs.unlink(file, () => {}));
});

// Automatic backups: download any kept copy, or take one now.
app.get('/admin/backups/:name', adminAuth, requireAdmin, requireConfirmed, exportApproval.requireApproval((req) => `Backup ${req.params.name}`), security.bulkExport((req) => `Backup ${req.params.name}`), (req, res, next) => {
  const file = backups.fileFor(req.params.name);
  if (!file) return next();
  team.log(req.admin, 'Downloaded a database backup', req.params.name);
  res.download(file, req.params.name);
});
app.post('/admin/backups/run', adminAuth, requireAdmin, sameOrigin, (req, res) => {
  const r = backups.run();
  team.log(req.admin, 'Took a database backup', r.ok ? r.name : r.error);
  res.redirect(`${adminUrl('settings', r.ok ? `Backup saved: ${r.name}` : `Backup failed: ${r.error}`)}#backups`);
});

app.get('/admin/reports/:section.csv', adminAuth, (req, res, next) => {
  const report = reports.build({ period: String(req.query.period || ''), isAdmin: req.admin.role === 'Admin' });
  const rows = reports.csv(req.params.section, report);
  if (!rows) return next();
  sendCsv(res, `report-${req.params.section}-${report.period.key}`, rows);
});

// Leading = + - @ would be run as a formula by Excel/Sheets, so neutralise it.
function csvCell(v) {
  let s = Array.isArray(v) ? v.join('; ') : String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Exports with personal data need the password again (security.js), are
// limited, and each one is in the security log.
// Jobs are public: every other CSV holds personal data, so it needs the password again (and a second Admin's approval when that is on).
const exportGuard = (req, res, next) => (req.params.type === 'jobs' ? next() : requireConfirmed(req, res, () => exportApproval.requireApproval((r) => `${r.params.type}.csv`)(req, res, next)));
app.get('/admin/export/:type.csv', adminAuth, (req, res, next) => {
  const { type } = req.params;
  if (!ADMIN_TABS.includes(type)) return next();
  if (['dashboard', 'reports', 'blog', 'settings', 'interviews', 'clients', 'team', 'templates'].includes(type)) return next();
  // Billing and the activity log are for Admins only.
  if (['placements', 'activity'].includes(type) && req.admin.role !== 'Admin') return requireAdmin(req, res, next);
  next();
}, exportGuard, limit('bulk-export', 20, 60 * 60 * 1000), security.bulkExport((req) => `${req.params.type}.csv`), (req, res, next) => {
  const { type } = req.params;
  const rows =
    type === 'jobs' ? jobs
    : type === 'placements' ? billing.csvRows()
    : type === 'activity' ? team.activity({ limit: 5000 })
    : type === 'talent' ? buildPool(searchableApplications(readSubmissions('applications'))).map(({ skillsAll, resumeText, history: h, interviews: ivs, emails, shared, ...c }) => ({ ...c, jobsApplied: c.jobsApplied.join('; '), resumeSkills: (c.resumeSkills || []).join(', ') }))
    : type === 'applications' ? readSubmissions('applications').map(applicationCsvRow)
    : readSubmissions(type);
  sendCsv(res, type, rows);
});

// Nested details (history, interviews, emails, client sharing) as readable text.
const csvDate = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '');
function applicationCsvRow(a) {
  const { history: h = [], interviews: ivs = [], emails = [], shared, resumeText, resumeSkills = [], screening: asked, ...rest } = a;
  return {
    ...rest,
    screeningAnswers: screening.csvText(a),
    stageHistory: h.map((x) => `${csvDate(x.at)}: ${x.from} → ${x.to} (${x.by})${x.rejectReason ? `: ${rejectReasons.labelOf(x.rejectReason)}` : ''}`).join(' | '),
    notSelectedReason: rejectReasons.labelOf(rejectReasons.reasonOf(a)),
    withdrawnReason: withdrawReasons.labelOf(a.withdrawReason),
    interviews: ivs.map((iv) => `${csvDate(iv.at)} ${iv.mode} (${iv.status})`).join(' | '),
    emails: emails.map((m) => `${csvDate(m.at)}: ${m.subject} (${m.by})`).join(' | '),
    sharedWithClient: shared ? `${csvDate(shared.sharedAt)}${shared.feedback ? ` · ${shared.feedback.decision}` : ''}` : '',
    skillsFromResume: resumeSkills.join(', '),
  };
}

function sendCsv(res, name, rows) {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => c !== 'token');
  const csv = [cols.map(csvCell).join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.attachment(`hireriv-${name}-${new Date().toISOString().slice(0, 10)}.csv`);
  res.send('﻿' + csv); // BOM so Excel reads ₹ and other UTF-8 correctly
}

app.post('/admin/resumes/reindex', adminAuth, requireAdmin, sameOrigin, async (req, res) => {
  const todo = readSubmissions('applications').filter((a) => a.resume && a.resumeText === undefined).slice(0, 300);
  // Reading files can take a while; collect the text first, then apply it to a
  // fresh copy of the list so applications, stage moves and deletions made in
  // the meantime are not overwritten.
  const found = new Map();
  for (const a of todo) found.set(a.id, { resume: a.resume, text: await resumes.extractText(path.join(UPLOADS_DIR, path.basename(a.resume)), a.resume) });
  const list = readSubmissions('applications');
  let read = 0;
  for (const a of list) {
    const f = found.get(a.id);
    if (!f || a.resume !== f.resume) continue; // deleted, or a new resume arrived meanwhile
    a.resumeText = f.text;
    a.resumeSkills = resumes.analyze(f.text, allJobSkills()).skills;
    if (f.text) read++;
  }
  writeSubmissions('applications', list);
  res.redirect(adminUrl('talent', `Read ${read} of ${todo.length} older resume${todo.length === 1 ? '' : 's'}${todo.length - read ? ` (${todo.length - read} couldn't be read: scans or old .doc files)` : ''}`));
});

// A resume link opened after it expired: the page it came from makes a fresh one.
function linkExpired(res, back) {
  res.status(410).set('Cache-Control', 'no-store').render('thanks', { title: 'Link expired', page: '', ok: false, noindex: true, message: `This download link has expired (they last ${uploadSafety.LINK_MINUTES} minutes). Go back and refresh the page for a new one.` });
}

app.get('/admin/resume/:file', adminAuth, (req, res) => {
  if (!downloadLinks.valid(req)) return linkExpired(res, '/admin?tab=applications');
  const file = path.basename(req.params.file);
  vault.send(res, path.join(UPLOADS_DIR, file), file, 'Resume');
});

// Development only: /dev/outbox shows the emails and texts saved to the outbox
// folder (sign-in links and codes), on this computer only (dev-outbox.js).
const devOutboxOn = devOutbox.register(app, { outboxDir: process.env.OUTBOX_DIR ? path.resolve(process.env.OUTBOX_DIR) : path.join(__dirname, 'data', 'outbox') });
app.locals.devOutbox = devOutboxOn && !process.env.SMTP_HOST;

// ---------- 404 / errors ----------
app.use((req, res) => res.status(404).render('404', { title: 'Page not found', page: '', noindex: true }));
app.use((err, req, res, next) => {
  // Unreadable or oversized request bodies are the sender's mistake, not a server error.
  if (err.type && err.status >= 400 && err.status < 500) {
    if (req.path.startsWith('/api/') || req.accepts(['html', 'json']) === 'json') return res.status(err.status).json({ ok: false, errors: [err.status === 413 ? 'the request is too large' : 'the request body could not be read'] });
    return res.status(err.status).render('thanks', { title: 'Something was wrong with that request', page: '', ok: false, message: 'Please go back and try again.', noindex: true });
  }
  if (process.env.LOG_FORMAT !== 'json') console.error(err);
  ops.recordError(req, err);
  siteAnalytics.track('server-error', `/${String(req.path).split('/')[1] || ''}`);
  res.status(500).render('thanks', { title: 'Something went wrong', page: '', ok: false, message: 'Something went wrong on our side. Please try again.', noindex: true });
});

// Flush and close the database cleanly on shutdown.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    try { siteAnalytics.flush(); } catch (e) { console.error(e.message); }
    try { integrationsDesk.flushUsage(); } catch (e) { console.error(e.message); }
    try { ops.save(); } catch (e) { console.error(e.message); }
    db.close();
    process.exit(0);
  });
}

// Heartbeat to an outside monitor (HEARTBEAT_URL, e.g. Healthchecks.io or
// Better Stack): a ping every few minutes while the database answers. The
// monitor alerts when pings stop, which catches a crashed, frozen or
// unreachable server that can't report itself.
if (process.env.HEARTBEAT_URL) {
  const beat = ops.track('heartbeat', () => ops.heartbeat(process.env.HEARTBEAT_URL, () => { try { db.count('jobs'); return true; } catch (e) { return false; } }), HEARTBEAT_MS);
  const tick = () => beat().catch((err) => console.error(`[heartbeat] ${err.message}`));
  setTimeout(tick, 5000).unref();
  setInterval(tick, HEARTBEAT_MS).unref();
}

app.listen(PORT, () => (process.env.LOG_FORMAT === 'json' ? ops.log('info', 'started', { port: Number(PORT), email: mailer.mode }) : console.log(`Hireriv running at http://localhost:${PORT} · email: ${mailer.mode}${devOutboxOn ? ` · sign-in links: http://localhost:${PORT}/dev/outbox` : ''}`)));
