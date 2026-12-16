// Employer workspaces: companies (invited by the team or signed up, then
// verified by the team), the people who work in them (see employer-team.js:
// one login per person, a role in each company), password login, the company
// profile, team, personal settings with mobile verification, and the portal.
const failureLog = require('./failure-log');
const crypto = require('crypto');
const path = require('path');
const vault = require('./vault');
const teamStore = require('./employer-team');
const employerTodo = require('./employer-todo');
const agencyRoles = require('./agency-roles');
const tf = require('./twofactor');
const { employerNext } = require('./next-page');

const { can, ROLES, ROLE_KEYS } = teamStore;

const SESSION_DAYS = 7;
const INVITE_HOURS = 72;
const RESET_HOURS = 2;
const COOKIE = 'hr_emp';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^[+\d][\d\s-]{7,16}$/;
const VERIFY_HOURS = 24;
// Two-step sign-in: the code page waits 10 minutes, a set-up QR code 15.
const CODE_COOKIE = 'hr_emp_code';
const CODE_MINUTES = 10;
const SETUP_MINUTES = 15;
const MAX_CODE_TRIES = 5;
// Personal mailboxes: allowed (many small employers use them) but flagged for
// the team, who check every self-signup before its jobs can go live.
const FREE_EMAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'ymail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'rediffmail.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'zohomail.in', 'gmx.com', 'mail.com']);
const isFreeEmail = (email) => FREE_EMAIL.has(String(email).split('@')[1] || '');

// GSTIN: 2-digit state code, PAN, entity number, Z, and a check character.
const GST_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
function gstinCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = GST_CHARS.indexOf(first14[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GST_CHARS[(36 - (sum % 36)) % 36];
}
const validGstin = (g) => /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g) && gstinCheckChar(g.slice(0, 14)) === g[14];

// Clients the team added are approved; self-signups once the team approves them.
const isApproved = (emp) => Boolean(emp) && emp.active && (!emp.selfSignup || Boolean(emp.approvedAt));

// ---------- passwords & tokens ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function checkPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// Only a SHA-256 of each emailed link token is stored, so a leaked data file
// cannot be used to take over accounts.
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('hex');

function passwordProblem(pw, confirm) {
  if (pw.length < 10) return 'password must be at least 10 characters';
  if (pw.length > 200) return 'password is too long';
  if (pw !== confirm) return "passwords don't match";
  return '';
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// ---------- company details ----------
const INDUSTRIES = [
  'Manufacturing', 'Logistics & Warehousing', 'Retail & E-commerce', 'IT & Software', 'Banking, Finance & Insurance', 'Healthcare & Pharma',
  'Construction & Real Estate', 'Hospitality & Food', 'Education', 'Facility & Security Services', 'Automotive', 'Agriculture',
  'Telecom', 'Media & Marketing', 'Professional Services', 'Staffing & HR', 'Government & Public Sector', 'Other',
];
const COMPANY_SIZES = ['1-10', '11-50', '51-200', '201-1,000', '1,001-5,000', '5,000+'];
const CIN_RE = /^[LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6}$/;
const UDYAM_RE = /^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/;
const PIN_RE = /^[1-9]\d{5}$/;
const URL_RE = /^https?:\/\/[^\s"'<>]+\.[^\s"'<>]+$/i;
// Fields an owner can change on the company profile (and PATCH /api/employers/me).
const COMPANY_FIELDS = ['company', 'industry', 'website', 'size', 'hiringLocations', 'about', 'gstin', 'cin', 'udyam', 'addressLine', 'city', 'state', 'pincode'];

// Checks company details. `input` holds only what's being changed; `ctx.cities`
// are the site's job locations, `ctx.states` the states. Unknown fields are refused.
function parseCompany(input, ctx, { required = [] } = {}) {
  const errors = [];
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { values: out, errors: ['send the company details as an object'] };
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  const str = (k, max) => String(input[k] ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
  for (const k of required) if (!String(input[k] ?? '').trim()) errors.push(`${{ company: 'Company name', industry: 'Industry', size: 'Company size' }[k] || k} is required.`);
  if (has('company')) out.company = str('company', 120);
  if (has('industry')) { out.industry = str('industry', 60); if (out.industry && !INDUSTRIES.includes(out.industry)) errors.push('Industry: choose from the list.'); }
  if (has('size')) { out.size = str('size', 20); if (out.size && !COMPANY_SIZES.includes(out.size)) errors.push('Company size: choose from the list.'); }
  if (has('website')) { out.website = str('website', 200); if (out.website && !URL_RE.test(out.website)) errors.push('Website must be a full address starting with https://'); }
  if (has('about')) out.about = String(input.about ?? '').trim().slice(0, 1000);
  if (has('hiringLocations')) {
    const list = [...new Set([].concat(input.hiringLocations ?? []).map(String).filter(Boolean))];
    if (list.some((c) => !ctx.cities.includes(c))) errors.push('Hiring locations: choose from the list.');
    if (list.length > 20) errors.push('Hiring locations: choose up to 20.');
    out.hiringLocations = list.filter((c) => ctx.cities.includes(c)).slice(0, 20);
  }
  if (has('gstin')) { out.gstin = str('gstin', 20).toUpperCase().replace(/\s+/g, ''); if (out.gstin && !validGstin(out.gstin)) errors.push("That GSTIN doesn't look right. Check it, or leave it blank and we'll ask for other proof."); }
  if (has('cin')) { out.cin = str('cin', 21).toUpperCase(); if (out.cin && !CIN_RE.test(out.cin)) errors.push("That CIN doesn't look right (21 characters, e.g. U74999MH2015PTC123456)."); }
  if (has('udyam')) { out.udyam = str('udyam', 19).toUpperCase(); if (out.udyam && !UDYAM_RE.test(out.udyam)) errors.push('Udyam number looks like UDYAM-MH-12-1234567.'); }
  if (has('addressLine')) out.addressLine = str('addressLine', 200);
  if (has('city')) out.city = str('city', 80);
  if (has('state')) { out.state = str('state', 60); if (out.state && !ctx.states.includes(out.state)) errors.push('State: choose from the list.'); }
  if (has('pincode')) { out.pincode = str('pincode', 6); if (out.pincode && !PIN_RE.test(out.pincode)) errors.push('PIN code must be 6 digits.'); }
  if (has('company') && !out.company) errors.push('Company name is required.');
  return { values: out, errors: [...new Set(errors)] };
}

// Where the team's check of a company stands.
function verificationOf(c) {
  if (!c) return 'none';
  if (c.rejectedAt && !c.active) return 'declined';
  if (!c.selfSignup || c.approvedAt) return 'verified';
  return 'pending';
}

const ALIASES = {
  '/employers/register': '/employer/register', '/employers/login': '/employer/login', '/employers/dashboard': '/employer',
  '/employers/company-profile': '/employer/company', '/employers/jobs': '/employer/jobs', '/employers/jobs/create': '/employer/jobs/new',
  '/employers/applicants': '/employer/applicants', '/employers/ats': '/employer/ats', '/employers/interviews': '/employer/interviews', '/employers/team': '/employer/team', '/employers/settings': '/employer/settings',
};
const OTP_MINUTES = 10;

function register(app, deps) {
  const { db, site, mailer, baseUrl, adminAuth, sameOrigin, adminUrl, limit, readSubmissions, saveSubmission, getJobs, appStatuses, placementsFor, timesheetsFor } = deps;
  const { writeSubmissions, uploadsDir, skillMatch, downloadLinks, linkExpired, sms, companyContext } = deps;
  const read = () => db.all('employers');
  const write = (list) => db.replaceAll('employers', list);
  const secureCookie = /^https:/.test(baseUrl);
  const team = teamStore.create({ readSubmissions, writeSubmissions, saveSubmission });
  // Set by trust.js: records verification decisions and offers an appeal.
  const hooks = {};
  const roleGate = (action) => (req, res, next) => (agencyRoles.can(req.admin, action) ? next() : res.status(403).render('thanks', { title: 'Not part of your role', page: '', ok: false, message: 'Your role does not include checking companies.', noindex: true }));
  const now = () => new Date().toISOString();

  // Logins used to belong to companies; once, each becomes a person who owns it.
  if (!db.metaGet('upgraded:employer-users-v1')) {
    const list = read();
    const moved = team.migrate(list);
    write(list);
    if (moved) console.log(`Moved ${moved} client login${moved === 1 ? '' : 's'} to company owners`);
    db.metaSet('upgraded:employer-users-v1', now());
  }
  team.pruneAudit();
  setInterval(team.pruneAudit, 24 * 3600000).unref();

  // A company's details for emails to one person (their name and email, the company's name).
  const addressed = (company, user) => ({ ...company, name: user.name, email: user.email });

  // ---------- sessions: one person, working in one company at a time ----------
  // The session's subject is "userId:companyId"; changing company issues a new one.
  const subjectOf = (userId, employerId) => `${userId}:${employerId}`;
  function startSession(res, userId, employerId) {
    const token = newToken();
    db.sessions.set('employer', sha(token), subjectOf(userId, employerId), Date.now() + SESSION_DAYS * 86400000);
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: secureCookie, maxAge: SESSION_DAYS * 86400000, path: '/' });
    const u = team.userById(userId);
    if (u && u.lastEmployerId !== employerId) { u.lastEmployerId = employerId; team.saveUser(u); }
  }
  function endSession(req, res) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token) db.sessions.delete('employer', sha(token));
    res.clearCookie(COOKIE, { path: '/' });
  }
  // Signs a person out everywhere, or everyone out of one company.
  const endUserSessions = (userId) => { for (const m of team.membershipsOf(userId)) db.sessions.deleteSubject('employer', subjectOf(userId, m.employerId)); };
  const endCompanySessions = (employerId) => { for (const m of team.membersOf(employerId)) db.sessions.deleteSubject('employer', subjectOf(m.userId, employerId)); db.sessions.deleteSubject('employer', employerId); };

  // The signed-in person, their membership and the company, or null.
  function context(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return null;
    const s = db.sessions.get('employer', sha(token));
    if (!s) return null;
    let [userId, employerId] = s.subject.split(':');
    // Sessions from before people had their own logins name only the company.
    if (!employerId) {
      employerId = userId;
      const owner = team.owners(employerId)[0];
      userId = owner ? owner.userId : '';
    }
    const user = team.userById(userId);
    const member = user && team.membership(user.id, employerId);
    const emp = member && read().find((e) => e.id === employerId);
    if (!user || !user.active || !user.emailVerifiedAt || !emp || !emp.active) return null;
    return { user, member, employer: emp };
  }
  const currentEmployer = (req) => { const c = context(req); return c ? c.employer : null; };
  const companiesOf = (userId) => {
    const list = read();
    return team.membershipsOf(userId).map((m) => ({ member: m, employer: list.find((e) => e.id === m.employerId) })).filter((x) => x.employer && x.employer.active);
  };
  function attach(req, res, c) {
    Object.assign(req, { employer: c.employer, employerUser: c.user, member: c.member });
    Object.assign(res.locals, {
      employer: c.employer, employerUser: c.user, member: c.member, roleLabel: ROLES[c.member.role].label,
      can: (action, job) => can(c.member, action, job), myCompanies: companiesOf(c.user.id),
    });
  }
  // Owners can require two-step sign-in for everyone in the company. Until a
  // member sets it up they can only reach their settings (and sign out).
  const needs2fa = (c) => Boolean(c.employer.require2fa) && !c.user.twoFactor;
  const SETUP_PATHS = /^\/employer\/(settings|logout)(\/|$)/;
  // Sign-in brings people back to the page they asked for (?next=).
  const loginUrl = (next, path = '/employer/login') => (next && next !== '/employer' ? `${path}?next=${encodeURIComponent(next)}` : path);
  const requireEmployer = (req, res, next) => {
    const c = context(req);
    if (!c) return res.redirect(loginUrl(req.method === 'GET' ? employerNext(req.originalUrl) : ''));
    attach(req, res, c);
    res.set('Cache-Control', 'no-store');
    if (needs2fa(c) && !SETUP_PATHS.test(req.path)) return res.redirect(`/employer/settings?msg=${encodeURIComponent(`${c.employer.company} requires two-step sign-in. Set it up below to carry on.`)}#two-step`);
    next();
  };
  // The same for JSON: a 401 instead of the login page.
  const requireEmployerApi = (req, res, next) => {
    const c = context(req);
    if (!c) return res.status(401).json({ ok: false, errors: ['sign in to your employer account first'] });
    attach(req, res, c);
    res.set('Cache-Control', 'no-store');
    if (needs2fa(c)) return res.status(403).json({ ok: false, errors: ['your company requires two-step sign-in: set it up under Settings first'] });
    next();
  };
  // Refuses (403) members whose role doesn't allow `action`.
  function forbid(req, res) {
    if (req.path.startsWith('/api/')) return res.status(403).json({ ok: false, errors: ['your role in this company does not allow that'] });
    page(res, 'employer-message', { title: 'Not allowed', heading: 'Your role does not allow this', message: `Ask a company owner at ${req.employer.company} if you need access.` }, 403);
  }
  const allow = (action) => (req, res, next) => (can(req.member, action) ? next() : forbid(req, res));
  setInterval(() => db.sessions.purgeExpired(), 3600000).unref();

  // One link kind at a time per person; issuing a new link voids the old one.
  function issueLink(user, kind, hours) {
    const token = newToken();
    user.link = { kind, hash: sha(token), exp: Date.now() + hours * 3600000 };
    team.saveUser(user);
    return `${baseUrl}/employer/${{ invite: 'setup', reset: 'reset', verify: 'verify' }[kind]}/${token}`;
  }
  function userByLink(token, kind) {
    const u = /^[a-f0-9]{64}$/.test(token) ? team.users().find((x) => x.link && x.link.kind === kind && x.link.hash === sha(token)) : null;
    return u && u.link.exp >= Date.now() && u.active ? u : null;
  }
  // The company to open for a person: the one they used last, else the first.
  function defaultCompany(user) {
    const mine = companiesOf(user.id);
    return (mine.find((x) => x.employer.id === user.lastEmployerId) || mine[0] || {}).employer || null;
  }

  const page = (res, view, locals, status = 200) => res.status(status).render(view, { page: 'employer', noindex: true, errors: [], ...locals });
  const ctx = () => companyContext();

  // ---------- admin: manage clients ----------
  // A client added by the team (also from a won sales opportunity, crm.js):
  // the contact becomes the company's owner. Someone who already has a login
  // (e.g. they work with another client) simply gets access to this one too.
  function createClient({ company: c, name: n, email: e, extra = {} }, byName) {
    const company = String(c || '').trim().slice(0, 120);
    const name = String(n || '').trim().slice(0, 120);
    const email = String(e || '').trim().toLowerCase().slice(0, 160);
    const list = read();
    const errors = [];
    if (!company) errors.push('company is required');
    if (!name) errors.push('contact name is required');
    if (!EMAIL_RE.test(email)) errors.push('email is invalid');
    if (list.some((x) => x.email === email && x.company.toLowerCase() === company.toLowerCase())) errors.push('this client already exists');
    if (errors.length) return { errors };
    const emp = { id: crypto.randomUUID(), company, name, email, active: true, createdAt: now(), ...extra };
    list.push(emp);
    write(list);
    const existing = team.userByEmail(email);
    const user = existing || team.newUser({ email, name });
    team.addMember(emp.id, user.id, 'owner', { by: byName });
    team.audit(emp.id, null, 'company-created', `by ${byName}`);
    const joined = Boolean(existing && existing.passwordHash);
    if (joined) mailer.employerMemberAdded(addressed(emp, user), ROLES.owner.label, `${baseUrl}/employer/login`, null);
    else mailer.employerInvite(addressed(emp, user), issueLink(user, 'invite', INVITE_HOURS), INVITE_HOURS);
    return { errors: [], employer: emp, joined };
  }
  app.post('/admin/clients', adminAuth, sameOrigin, (req, res) => {
    const r = createClient(req.body, req.admin.name);
    if (r.errors.length) return res.redirect(adminUrl('clients', `Could not add client: ${r.errors.join(', ')}`));
    res.redirect(adminUrl('clients', `Invited ${r.employer.name} (${r.employer.company}) · ${r.joined ? 'added to their existing login' : 'setup link emailed'}`));
  });

  // A new set-up or reset link for the company's owners.
  app.post('/admin/clients/:id/invite', adminAuth, sameOrigin, (req, res, next) => {
    const emp = read().find((e) => e.id === req.params.id);
    if (!emp) return next();
    const sentTo = [];
    for (const m of team.owners(emp.id)) {
      const u = team.userById(m.userId);
      if (!u) continue;
      if (u.passwordHash) mailer.employerReset(addressed(emp, u), issueLink(u, 'reset', INVITE_HOURS), INVITE_HOURS);
      else mailer.employerInvite(addressed(emp, u), issueLink(u, 'invite', INVITE_HOURS), INVITE_HOURS);
      sentTo.push(u.email);
    }
    res.redirect(adminUrl('clients', sentTo.length ? `New link emailed to ${sentTo.join(', ')}` : `${emp.company} has no owner to email`));
  });

  // Someone at the company lost their phone and their recovery codes: the
  // Hireriv team resets two-step sign-in (after checking who is asking) and
  // signs them out everywhere; they set it up again after their password.
  app.post('/admin/clients/:id/reset-two-step', adminAuth, roleGate('verify.review'), sameOrigin, (req, res, next) => {
    const emp = read().find((e) => e.id === req.params.id);
    if (!emp) return next();
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
    const u = team.userByEmail(email);
    const back = (msg) => res.redirect(`/admin/clients/${emp.id}?msg=${encodeURIComponent(msg)}`);
    if (!u || !team.membership(u.id, emp.id)) return back(`${email || 'That email'} is not a login at ${emp.company}.`);
    if (!u.twoFactor) return back(`${u.email} doesn't use two-step sign-in.`);
    Object.assign(u, { twoFactor: null, twoFactorPending: null });
    team.saveUser(u);
    endUserSessions(u.id);
    team.audit(emp.id, { id: '', name: `${req.admin.name} (${site.name} team)` }, 'two-step-reset', u.email);
    mailer.employerSecurityNotice(u, 'Your two-step sign-in was reset', `the ${site.name} team reset two-step sign-in for your employer account at your request, and you were signed out. Sign in with your password and set it up again under Settings. If you didn't ask for this, reply to this email straight away.`);
    back(`Two-step sign-in reset for ${u.email}. They were signed out and can set it up again.`);
  });

  app.post('/admin/clients/:id/toggle', adminAuth, sameOrigin, (req, res, next) => {
    const list = read();
    const emp = list.find((e) => e.id === req.params.id);
    if (!emp) return next();
    // A suspension or closure by trust & safety is lifted only from its case or an appeal.
    if (emp.suspension || emp.terminatedAt) return res.redirect(adminUrl('clients', `${emp.company} was ${emp.terminatedAt ? 'closed' : 'suspended'} by trust & safety: change it from its case`));
    emp.active = !emp.active;
    write(list);
    // Deactivating signs everyone at the company out.
    if (!emp.active) endCompanySessions(emp.id);
    team.audit(emp.id, null, emp.active ? 'company-reactivated' : 'company-deactivated', `by ${req.admin.name}`);
    res.redirect(adminUrl('clients', `${emp.company} ${emp.active ? 're-activated' : 'deactivated'}`));
  });

  // Company verification (separate from approving each job): the team checks
  // the company (GSTIN, CIN, website, a call) and verifies or declines it.
  // An open check is waiting for the team, or for the company's answer to a question.
  const OPEN_CHECKS = ['pending', 'info-requested'];
  function closeVerification(emp, outcome, by, note = '') {
    const list = readSubmissions('employer-verifications');
    const open = list.find((v) => v.employerId === emp.id && OPEN_CHECKS.includes(v.status));
    if (open) {
      Object.assign(open, { status: outcome, reviewedAt: now(), reviewedBy: by.name, reviewedById: by.id || '', note });
      writeSubmissions('employer-verifications', list);
      return open;
    }
    return saveSubmission('employer-verifications', { employerId: emp.id, status: outcome, submittedBy: '', reviewedAt: now(), reviewedBy: by.name, reviewedById: by.id || '', note, details: verificationDetails(emp) });
  }
  const verificationDetails = (emp) => Object.fromEntries(['company', 'gstin', 'cin', 'udyam', 'website', 'industry', 'addressLine', 'city', 'state', 'pincode'].map((k) => [k, emp[k] || '']));
  const ownersOf = (emp) => team.owners(emp.id).map((m) => team.userById(m.userId)).filter(Boolean).map((u) => addressed(emp, u));

  // The team's decisions on a company that signed up itself. `by` is the
  // team member ({ id, name }); each returns { errors } or the record.
  function verifyCompany(empId, by) {
    const list = read();
    const emp = list.find((e) => e.id === empId && e.selfSignup);
    if (!emp) return { status: 404, errors: ['company not found'] };
    if (emp.approvedAt && !emp.recheck) return { status: 409, errors: ['this company is already verified'] };
    if (!emp.active) return { status: 409, errors: ['this company is closed or suspended'] };
    // A verified company whose details changed: the new details are confirmed.
    const recheck = Boolean(emp.recheck);
    if (recheck) { emp.recheckHistory = [...(emp.recheckHistory || []), { ...emp.recheck, confirmedAt: now(), confirmedBy: by.name }].slice(-20); delete emp.recheck; } else Object.assign(emp, { approvedAt: now(), approvedBy: by.name });
    emp.checkedAt = now();
    delete emp.infoRequestedAt;
    write(list);
    const record = closeVerification(emp, 'verified', by);
    team.audit(emp.id, null, recheck ? 'company-details-confirmed' : 'company-verified', `by ${by.name}`);
    if (!recheck) for (const owner of ownersOf(emp)) mailer.employerApproved(owner);
    return { status: 200, employer: emp, record };
  }
  function declineCompany(empId, by, reason) {
    const list = read();
    const emp = list.find((e) => e.id === empId && e.selfSignup && !e.approvedAt);
    if (!emp) return { status: 404, errors: ['company not found or already verified'] };
    if (emp.rejectedAt) return { status: 409, errors: ['this sign-up was already declined'] };
    Object.assign(emp, { active: false, rejectedAt: now(), rejectedReason: reason });
    write(list);
    endCompanySessions(emp.id);
    const record = closeVerification(emp, 'declined', by, reason);
    team.audit(emp.id, null, 'company-declined', reason);
    return { status: 200, employer: emp, record, owners: ownersOf(emp) };
  }
  // Asks the company for more (a document, a website, a call); the company
  // answers by sending its details again from its Company profile.
  function requestCompanyInfo(empId, by, note) {
    const list = read();
    const emp = list.find((e) => e.id === empId && e.selfSignup && (!e.approvedAt || e.recheck) && e.active);
    if (!emp) return { status: 404, errors: ['company not found or already decided'] };
    const checks = readSubmissions('employer-verifications');
    let record = checks.find((v) => v.employerId === emp.id && OPEN_CHECKS.includes(v.status));
    if (record && record.status === 'info-requested') return { status: 409, errors: ['we are already waiting for this company to answer'] };
    if (record) {
      Object.assign(record, { status: 'info-requested', note, infoRequestedAt: now(), infoRequestedBy: by.name, infoRequestedById: by.id || '' });
      writeSubmissions('employer-verifications', checks);
    } else record = saveSubmission('employer-verifications', { employerId: emp.id, status: 'info-requested', submittedBy: 'sign-up', note, infoRequestedAt: now(), infoRequestedBy: by.name, infoRequestedById: by.id || '', details: verificationDetails(emp) });
    emp.infoRequestedAt = now();
    write(list);
    team.audit(emp.id, null, 'verification-info-requested', note);
    for (const owner of ownersOf(emp)) mailer.employerInfoRequested(owner, note);
    return { status: 200, employer: emp, record };
  }
  // Trust & safety: new job postings held (the company can still sign in,
  // reply to candidates and keep its live jobs), or the hold lifted.
  function setPostingHold(empId, hold, by) {
    const list = read();
    const emp = list.find((e) => e.id === empId);
    if (!emp) return null;
    if (hold) emp.postingHold = hold;
    else if (emp.postingHold) { emp.postingHoldHistory = [...(emp.postingHoldHistory || []), { ...emp.postingHold, liftedAt: now(), liftedBy: by ? by.name : '' }].slice(-20); delete emp.postingHold; }
    write(list);
    team.audit(emp.id, null, hold ? 'postings-held' : 'postings-released', hold ? hold.reason : `by ${by ? by.name : 'the team'}`);
    return emp;
  }
  // Trust & safety: a suspension (reversible) or a closure; both sign everyone out.
  function restrictCompany(empId, fields) {
    const list = read();
    const emp = list.find((e) => e.id === empId);
    if (!emp) return null;
    Object.assign(emp, { active: false, ...fields });
    write(list);
    endCompanySessions(emp.id);
    team.audit(emp.id, null, fields.terminatedAt ? 'company-closed' : 'company-suspended', fields.suspension ? fields.suspension.reason : fields.terminationReason || '');
    return emp;
  }
  function reinstateCompany(empId, by) {
    const list = read();
    const emp = list.find((e) => e.id === empId);
    if (!emp) return null;
    const history = [...(emp.restrictionHistory || []), { at: now(), by: by.name, suspension: emp.suspension || null, terminatedAt: emp.terminatedAt || null }];
    for (const k of ['suspension', 'terminatedAt', 'terminatedBy', 'terminationReason']) delete emp[k];
    Object.assign(emp, { active: true, restrictionHistory: history.slice(-20) });
    write(list);
    team.audit(emp.id, null, 'company-reinstated', `by ${by.name}`);
    return emp;
  }
  // An appeal against a declined sign-up was upheld: back in the queue.
  function reopenVerification(empId, by) {
    const list = read();
    const emp = list.find((e) => e.id === empId && e.selfSignup && !e.approvedAt);
    if (!emp) return null;
    emp.active = true;
    delete emp.rejectedAt;
    delete emp.rejectedReason;
    write(list);
    saveSubmission('employer-verifications', { employerId: emp.id, status: 'pending', submittedBy: `appeal (reopened by ${by.name})`, details: verificationDetails(emp) });
    team.audit(emp.id, null, 'verification-reopened', `appeal upheld by ${by.name}`);
    return emp;
  }

  app.post('/admin/clients/:id/approve', adminAuth, roleGate('verify.review'), sameOrigin, (req, res, next) => {
    const r = verifyCompany(req.params.id, req.admin);
    if (r.status === 404) return next();
    const emp = r.employer || read().find((e) => e.id === req.params.id);
    if (r.errors && r.status !== 409) return res.redirect(adminUrl('clients', r.errors.join(', ')));
    if (hooks.decided) hooks.decided(req.admin, 'verify', emp, '');
    res.redirect(adminUrl('clients', `${emp.company} approved · their jobs can now go live after review`));
  });

  app.post('/admin/clients/:id/reject', adminAuth, roleGate('verify.review'), sameOrigin, (req, res, next) => {
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    const r = declineCompany(req.params.id, req.admin, reason);
    if (r.errors) return next();
    if (hooks.decided) hooks.decided(req.admin, 'decline', r.employer, reason);
    else for (const owner of r.owners) mailer.employerRejected(owner, reason);
    res.redirect(adminUrl('clients', `${r.employer.company}'s sign-up was declined and the account closed`));
  });

  // ---------- employer: self-signup and email confirmation ----------
  const registerPage = (res, locals, status = 200) => page(res, 'employer-register', { title: 'Create an employer account', values: {}, done: false, industries: INDUSTRIES, sizes: COMPANY_SIZES, ...ctx(), ...locals }, status);
  app.get('/employer/register', (req, res) => {
    if (currentEmployer(req)) return res.redirect('/employer');
    registerPage(res, {});
  });

  // Shared by the form and POST /api/employers/register. Returns errors, or []
  // once the confirmation email is on its way (the same for existing emails).
  function signUp(body) {
    const get = (k, max) => String(body[k] ?? '').trim().slice(0, max);
    const person = { name: get('name', 120), email: get('email', 160).toLowerCase(), phone: get('phone', 20) };
    const { values: company, errors } = parseCompany(
      { company: body.company, industry: body.industry, size: body.size, website: body.website ?? '', gstin: body.gstin ?? '', hiringLocations: body.hiringLocations ?? [], city: body.city ?? '', state: body.state ?? '' },
      ctx(), { required: ['company', 'industry', 'size'] });
    if (!person.name) errors.push('Please enter your name.');
    if (!EMAIL_RE.test(person.email)) errors.push('Please enter a valid work email.');
    if (!PHONE_RE.test(person.phone)) errors.push('Please enter a valid mobile number.');
    const problem = passwordProblem(String(body.password || ''), String(body.confirm ?? body.password ?? ''));
    if (problem) errors.push(`${problem[0].toUpperCase()}${problem.slice(1)}.`);
    if (!(body.agree === true || body.agree === '1' || body.agree === 'on')) errors.push('Please agree to the Terms of Use, Job posting rules and Privacy Policy.');
    if (errors.length) return { errors: [...new Set(errors)], person, company };

    // The same reply either way, so the form can't reveal who has an account.
    const existing = team.userByEmail(person.email);
    if (existing) {
      const own = companiesOf(existing.id)[0];
      mailer.employerAlreadyRegistered({ company: own ? own.employer.company : company.company, name: existing.name, email: existing.email });
      return { errors: [] };
    }
    const emp = {
      id: crypto.randomUUID(), ...company, name: person.name, email: person.email, phone: person.phone, freeEmail: isFreeEmail(person.email),
      active: true, selfSignup: true, createdAt: now(), emailVerifiedAt: null, approvedAt: null, termsAcceptedAt: now(),
    };
    const list = read();
    list.push(emp);
    write(list);
    const user = team.newUser({ ...person, passwordHash: hashPassword(String(body.password)) });
    team.addMember(emp.id, user.id, 'owner', { by: 'sign-up' });
    team.audit(emp.id, user, 'company-registered');
    if (deps.leadCapture) deps.leadCapture.capture('Employer registration', { company: emp.company, name: person.name, email: person.email, phone: person.phone, industry: emp.industry, city: emp.city }, { employerId: emp.id, sourceDetail: 'Employer sign-up' });
    mailer.employerVerify(addressed(emp, user), issueLink(user, 'verify', VERIFY_HOURS), VERIFY_HOURS);
    return { errors: [] };
  }

  app.post('/employer/register', limit('employer-register', 5), sameOrigin, (req, res) => {
    if (String(req.body.website_url || req.body.fax || '').trim()) return registerPage(res, { done: true, title: 'Check your email' }); // bot trap
    const r = signUp(req.body);
    if (r.errors.length) return registerPage(res, { values: { ...req.body, password: '', confirm: '' }, errors: r.errors }, 400);
    registerPage(res, { done: true, title: 'Check your email' });
  });
  app.post('/api/employers/register', limit('employer-register', 5), sameOrigin, (req, res) => {
    const body = req.body || {};
    if (String(body.website_url || '').trim()) return res.status(202).json({ ok: true });
    const r = signUp(body);
    if (r.errors.length) return res.status(400).json({ ok: false, errors: r.errors });
    res.status(202).json({ ok: true, message: 'Check your email: confirm it to open your employer account.' });
  });

  const expired = (res, message) => page(res, 'employer-message', { title: 'Link expired', heading: 'This link has expired', message }, 410);
  // GET shows a button (mail scanners open links); POST confirms.
  app.get('/employer/verify/:token', (req, res) => {
    const user = userByLink(req.params.token, 'verify');
    const emp = user && companiesOf(user.id).map((x) => x.employer)[0];
    if (!user) return expired(res, 'Confirmation links work once and expire after 24 hours. Log in with your email and password and we\'ll send a new one.');
    page(res, 'employer-verify', { title: 'Confirm your email', emp: emp ? addressed(emp, user) : { company: '', email: user.email } });
  });

  app.post('/employer/verify/:token', limit('employer-password', 10), sameOrigin, (req, res) => {
    const user = userByLink(req.params.token, 'verify');
    if (!user) return expired(res, 'Log in with your email and password and we\'ll send a new confirmation link.');
    Object.assign(user, { emailVerifiedAt: now(), link: null });
    team.saveUser(user);
    const list = read();
    const emp = defaultCompany(user) && list.find((e) => e.id === defaultCompany(user).id);
    if (!emp) return expired(res, 'This account is no longer linked to a company.');
    if (!emp.emailVerifiedAt) {
      emp.emailVerifiedAt = user.emailVerifiedAt;
      write(list);
      // Signing up is the company's first request for verification.
      if (!readSubmissions('employer-verifications').some((v) => v.employerId === emp.id && OPEN_CHECKS.includes(v.status))) saveSubmission('employer-verifications', { employerId: emp.id, status: 'pending', submittedBy: user.name, details: verificationDetails(emp) });
      mailer.employerSignedUp(emp, `${baseUrl}/admin?tab=clients`);
    }
    team.audit(emp.id, user, 'email-confirmed');
    if (user.twoFactor) return page(res, 'employer-login', { title: 'Employer login', email: user.email, msg: 'Email confirmed. Sign in with your password and app code.' });
    startSession(res, user.id, emp.id);
    res.redirect('/employer?welcome=1');
  });

  // ---------- set password (invite) / reset ----------
  for (const kind of ['invite', 'reset']) {
    const route = `/employer/${kind === 'invite' ? 'setup' : 'reset'}/:token`;
    app.get(route, (req, res) => {
      const user = userByLink(req.params.token, kind);
      if (!user) return expired(res, 'Set-up and reset links work once and expire. Ask your Hireriv account manager or a company owner for a new one, or use "Forgot password" on the login page.');
      const emp = defaultCompany(user) || { company: site.name };
      page(res, 'employer-password', { title: kind === 'invite' ? 'Set up your account' : 'Choose a new password', emp: addressed(emp, user), kind });
    });
    app.post(route, limit('employer-password', 10), sameOrigin, (req, res) => {
      const user = userByLink(req.params.token, kind);
      if (!user) return expired(res, 'Ask your Hireriv account manager or a company owner for a new link.');
      const emp = defaultCompany(user);
      const pw = String(req.body.password || '');
      const problem = passwordProblem(pw, String(req.body.confirm || ''));
      if (problem) return page(res, 'employer-password', { title: 'Set your password', emp: addressed(emp || { company: site.name }, user), kind, errors: [problem] }, 400);
      // The link reached their inbox, so the email is confirmed too.
      Object.assign(user, { passwordHash: hashPassword(pw), link: null, passwordSetAt: now(), emailVerifiedAt: user.emailVerifiedAt || now() });
      team.saveUser(user);
      loginFailures.clear(String(user.email || '').toLowerCase());
      // A password change ends every other session for this person.
      endUserSessions(user.id);
      if (!emp) return expired(res, 'Your password is saved, but your login is not linked to a company any more.');
      team.audit(emp.id, user, kind === 'invite' ? 'joined' : 'password-reset');
      if (user.twoFactor) return page(res, 'employer-login', { title: 'Employer login', email: user.email, msg: 'Password updated. Sign in with it and the code from your authenticator app.' });
      startSession(res, user.id, emp.id);
      res.redirect(kind === 'invite' ? '/employer?welcome=1' : '/employer?msg=' + encodeURIComponent('Password updated. You are signed in.'));
    });
  }

  // ---------- login / logout / forgot / switch company ----------
  app.get('/employer/login', (req, res) => {
    res.locals.loginNext = employerNext(req.query.next);
    if (currentEmployer(req)) return res.redirect(res.locals.loginNext || '/employer');
    page(res, 'employer-login', { title: 'Employer login', email: '' });
  });

  // Wrong passwords per account (any connection): 10 in 15 minutes locks that
  // account's password sign-in for the rest of the 15 minutes.
  // Kept across restarts (failure-log.js).
  const LOCK_MS = 15 * 60 * 1000;
  const loginFailures = failureLog.create(db, 'employer-login', LOCK_MS);
  const MAX_LOGIN_FAILURES = 10;
  app.post('/employer/login', limit('employer-login', 10, 15 * 60 * 1000), sameOrigin, (req, res) => {
    const goTo = res.locals.loginNext = employerNext(req.body.next);
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
    const pw = String(req.body.password || '').slice(0, 200);
    if (loginFailures.count(email) >= MAX_LOGIN_FAILURES) return page(res, 'employer-login', { title: 'Employer login', email, errors: ['Too many wrong passwords for this account. Wait 15 minutes, or reset your password.'] }, 429);
    const user = team.userByEmail(email);
    // Same message and similar work for unknown emails, so accounts can't be probed.
    const ok = user && user.active && user.passwordHash ? checkPassword(pw, user.passwordHash) : (hashPassword(pw), false);
    if (!ok) {
      if (email) loginFailures.note(email);
      return page(res, 'employer-login', { title: 'Employer login', email, errors: ['Email or password is incorrect.'] }, 401);
    }
    loginFailures.clear(email);
    const emp = defaultCompany(user);
    if (!user.emailVerifiedAt) {
      if (emp) mailer.employerVerify(addressed(emp, user), issueLink(user, 'verify', VERIFY_HOURS), VERIFY_HOURS);
      return page(res, 'employer-login', { title: 'Employer login', email, errors: ['Please confirm your email first. We\'ve sent you a new confirmation link.'] }, 403);
    }
    if (!emp) return page(res, 'employer-login', { title: 'Employer login', email, errors: ['Your login is not linked to an active company. Ask a company owner to add you again, or contact us.'] }, 403);
    if (user.twoFactor) {
      // The password is right; the session starts only once the code is too.
      const token = newToken();
      db.sessions.set('employer-code', sha(token), subjectOf(user.id, emp.id), Date.now() + CODE_MINUTES * 60000);
      res.cookie(CODE_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: secureCookie, maxAge: CODE_MINUTES * 60000, path: '/employer/login' });
      return res.redirect(loginUrl(goTo, '/employer/login/code'));
    }
    startSession(res, user.id, emp.id);
    team.audit(emp.id, user, 'signed-in');
    res.redirect(goTo || '/employer');
  });

  // ---------- two-step sign-in ----------
  // An authenticator code, or one of the single-use recovery codes.
  function useSecondFactor(userId, input) {
    const u = team.userById(userId);
    const t = u && u.twoFactor;
    if (!t) return null;
    const step = tf.verifyCode(t.secret, input, { lastStep: t.lastStep });
    if (step !== null) {
      u.twoFactor = { ...t, lastStep: step };
      team.saveUser(u);
      return { how: 'code' };
    }
    const i = tf.findRecovery(t.recovery, input);
    if (i < 0) return null;
    const recovery = t.recovery.slice();
    recovery[i] = null;
    u.twoFactor = { ...t, recovery };
    team.saveUser(u);
    return { how: 'recovery', left: recovery.filter(Boolean).length };
  }
  const recoveryLeft = (t) => (t && t.recovery ? t.recovery.filter(Boolean).length : 0);
  function pendingCode(req) {
    const token = parseCookies(req.headers.cookie)[CODE_COOKIE];
    const s = token && db.sessions.get('employer-code', sha(token));
    if (!s) return null;
    const [userId, employerId] = s.subject.split(':');
    const user = team.userById(userId);
    return user && user.active ? { key: sha(token), user, employerId } : null;
  }
  const endPending = (res, key) => { db.sessions.delete('employer-code', key); res.clearCookie(CODE_COOKIE, { path: '/employer/login' }); };
  const codeTries = new Map();
  const codePage = (res, errors = [], status = 200) => page(res, 'employer-code', { title: 'Enter your code', errors }, status);
  app.get('/employer/login/code', (req, res) => {
    res.locals.loginNext = employerNext(req.query.next);
    if (!pendingCode(req)) return res.redirect(loginUrl(res.locals.loginNext));
    res.set('Cache-Control', 'no-store');
    codePage(res);
  });
  app.post('/employer/login/code', limit('employer-login-code', 20, 15 * 60 * 1000), sameOrigin, (req, res) => {
    const goTo = res.locals.loginNext = employerNext(req.body.next);
    const p = pendingCode(req);
    if (!p) return page(res, 'employer-login', { title: 'Employer login', email: '', errors: ['That took too long. Sign in again.'] }, 401);
    const email = String(p.user.email || '').toLowerCase();
    if (loginFailures.count(email) >= MAX_LOGIN_FAILURES) { endPending(res, p.key); return page(res, 'employer-login', { title: 'Employer login', email, errors: ['Too many wrong codes for this account. Wait 15 minutes, then sign in again.'] }, 429); }
    const used = useSecondFactor(p.user.id, String(req.body.code || '').slice(0, 40));
    if (!used) {
      loginFailures.note(email);
      const tries = (codeTries.get(p.key) || 0) + 1;
      codeTries.set(p.key, tries);
      if (tries >= MAX_CODE_TRIES) { codeTries.delete(p.key); endPending(res, p.key); return page(res, 'employer-login', { title: 'Employer login', email, errors: ['Too many wrong codes. Sign in again.'] }, 401); }
      return codePage(res, ["That code didn't work. Codes change every 30 seconds, so use the one showing now."], 401);
    }
    codeTries.delete(p.key);
    endPending(res, p.key);
    loginFailures.clear(email);
    const emp = read().find((e) => e.id === p.employerId && e.active) || defaultCompany(p.user);
    if (!emp) return page(res, 'employer-login', { title: 'Employer login', email, errors: ['Your login is not linked to an active company. Ask a company owner to add you again, or contact us.'] }, 403);
    startSession(res, p.user.id, emp.id);
    if (used.how === 'recovery') {
      team.audit(emp.id, p.user, 'signed-in', `with a recovery code (${used.left} left)`);
      mailer.employerSecurityNotice(p.user, 'A recovery code was used to sign in', `someone signed in to your ${site.name} employer account with one of your recovery codes. ${used.left} unused code${used.left === 1 ? '' : 's'} left. If this wasn't you, change your password straight away and make new recovery codes.`);
    } else team.audit(emp.id, p.user, 'signed-in');
    res.redirect(goTo || '/employer');
  });

  app.post('/employer/logout', sameOrigin, (req, res) => {
    endSession(req, res);
    res.redirect('/employer/login');
  });

  app.get('/employer/forgot', (req, res) => page(res, 'employer-forgot', { title: 'Reset your employer password', sent: false }));

  app.post('/employer/forgot', limit('employer-forgot', 5), sameOrigin, (req, res) => {
    const user = team.userByEmail(String(req.body.email || '').trim());
    if (user && user.active && user.passwordHash) {
      const emp = defaultCompany(user) || { company: site.name };
      mailer.employerReset(addressed(emp, user), issueLink(user, 'reset', RESET_HOURS), RESET_HOURS);
    }
    page(res, 'employer-forgot', { title: 'Reset your employer password', sent: true });
  });

  // People who work with several companies switch between them; the company
  // comes from their own memberships, never from what the browser asks for alone.
  app.post('/employer/switch', requireEmployer, limit('employer-switch', 30), sameOrigin, (req, res) => {
    const target = companiesOf(req.employerUser.id).find((x) => x.employer.id === String(req.body.employerId || ''));
    if (!target) return res.redirect('/employer?msg=' + encodeURIComponent('You are not a member of that company.'));
    endSession(req, res);
    startSession(res, req.employerUser.id, target.employer.id);
    res.redirect('/employer?msg=' + encodeURIComponent(`Now working in ${target.employer.company}.`));
  });

  // /employers/* addresses from the product plan lead to the portal pages.
  for (const [from, to] of Object.entries(ALIASES)) {
    app.get(from, (req, res) => res.redirect(301, to));
  }
  app.get('/employers/jobs/:id/edit', (req, res) => res.redirect(301, `/employer/jobs/${encodeURIComponent(req.params.id)}/edit`));

  // ---------- requirements (the team sources the role) ----------
  app.post('/employer/requirements', requireEmployer, allow('requirements.send'), limit('employer-req', 10), sameOrigin, (req, res) => {
    const emp = req.employer;
    const get = (k, max = 2000) => String(req.body[k] ?? '').trim().slice(0, max);
    const data = { roles: get('roles', 300), headcount: get('headcount', 10), hiringType: get('hiringType', 40), location: get('location', 120), timeline: get('timeline', 60), budget: get('budget', 120), message: get('message') };
    if (!data.roles) return res.redirect('/employer?msg=' + encodeURIComponent('Please describe the role(s) you need.'));
    const entry = saveSubmission('hire-requests', { company: emp.company, name: req.employerUser.name, email: req.employerUser.email, phone: req.employerUser.phone || '', ...data, employerId: emp.id, source: 'Client portal', status: 'Received' });
    mailer.hireRequestReceived(entry);
    deps.events.staffingRequest(entry);
    team.audit(emp.id, req.employerUser, 'requirement-sent', data.roles);
    res.redirect('/employer?msg=' + encodeURIComponent('Requirement sent. Your account manager will be in touch within one working day.'));
  });

  // ---------- company profile and verification ----------
  const companyPage = (req, res, locals = {}, status = 200) => page(res, 'employer-company', {
    title: `${req.employer.company} · Company profile`, tab: 'company', industries: INDUSTRIES, sizes: COMPANY_SIZES, ...ctx(),
    verification: verificationOf(req.employer), checks: readSubmissions('employer-verifications').filter((v) => v.employerId === req.employer.id).slice(0, 10),
    values: req.employer, msg: String(req.query.msg || ''), docTypes: require('./company-trust').DOC_TYPES, ...locals,
  }, status);
  app.get('/employer/company', requireEmployer, (req, res) => companyPage(req, res));

  // Saves company details. Changing the name or registration numbers of a
  // company awaiting checks sends the new details to the team.
  function updateCompany(req, input) {
    const { values, errors } = parseCompany(input, ctx());
    if (errors.length) return { errors };
    const list = read();
    const emp = list.find((e) => e.id === req.employer.id);
    const changed = Object.keys(values).filter((k) => JSON.stringify(emp[k] ?? '') !== JSON.stringify(values[k]));
    Object.assign(emp, values, { updatedAt: now() });
    write(list);
    if (changed.length) team.audit(emp.id, req.employerUser, 'company-updated', changed.join(', '));
    const identity = changed.filter((k) => ['company', 'gstin', 'cin', 'udyam'].includes(k));
    if (identity.length && verificationOf(emp) === 'verified' && emp.selfSignup) {
      // The company stays verified while the team checks the new details;
      // its public label says they are being checked again.
      emp.identityHistory = [...(emp.identityHistory || []), { at: now(), by: req.employerUser.name, fields: identity }].slice(-20);
      emp.recheck = { at: now(), by: req.employerUser.name, fields: identity };
      write(list);
      const checks = readSubmissions('employer-verifications');
      if (!checks.some((v) => v.employerId === emp.id && OPEN_CHECKS.includes(v.status))) saveSubmission('employer-verifications', { employerId: emp.id, status: 'pending', kind: 'recheck', submittedBy: req.employerUser.name, reason: `Changed after verification: ${identity.join(', ')}`, details: verificationDetails(emp) });
      mailer.employerDetailsChanged(emp, req.employerUser, identity, `${baseUrl}/admin/verifications`);
    }
    return { employer: emp, errors: [] };
  }
  app.post('/employer/company', requireEmployer, allow('company.edit'), limit('employer-company', 20), sameOrigin, (req, res) => {
    const input = Object.fromEntries(COMPANY_FIELDS.filter((k) => k !== 'hiringLocations').map((k) => [k, req.body[k] ?? '']));
    input.hiringLocations = req.body.hiringLocations ?? [];
    const r = updateCompany(req, input);
    if (r.errors.length) return companyPage(req, res, { values: { ...req.employer, ...input }, errors: r.errors }, 400);
    res.redirect('/employer/company?msg=' + encodeURIComponent('Company profile saved.'));
  });
  // Sending details for checking (with the representative and documents) is
  // in company-trust.js: POST /employer/company/verify and the API.

  // ---------- team ----------
  const teamPage = (req, res, locals = {}, status = 200) => {
    const users = team.users();
    const rows = team.membersOf(req.employer.id).map((m) => {
      const u = users.find((x) => x.id === m.userId) || {};
      return { ...m, name: u.name, email: u.email, joined: Boolean(u.passwordHash), twoStep: Boolean(u.twoFactor), you: m.userId === req.employerUser.id };
    });
    const jobs = getJobs().filter((j) => j.employerId === req.employer.id);
    page(res, 'employer-team', { title: `${req.employer.company} · Team`, tab: 'team', rows, roles: ROLES, jobs, require2fa: Boolean(req.employer.require2fa), meHas2fa: Boolean(req.employerUser.twoFactor), isOwner: req.member.role === 'owner', log: can(req.member, 'team.manage') ? team.auditOf(req.employer.id, 40) : [], msg: String(req.query.msg || ''), values: {}, ...locals }, status);
  };
  const toTeam = (res, msg) => res.redirect('/employer/team?msg=' + encodeURIComponent(msg));
  app.get('/employer/team', requireEmployer, (req, res) => teamPage(req, res));

  // Owners require two-step sign-in for everyone (turning it on needs their own first).
  app.post('/employer/team/require-two-step', requireEmployer, allow('team.manage'), limit('employer-team', 20), sameOrigin, (req, res) => {
    if (req.member.role !== 'owner') return toTeam(res, 'Only a company owner can change this.');
    const on = req.body.on === '1';
    if (on && !req.employerUser.twoFactor) return toTeam(res, 'Turn on two-step sign-in for your own login first (Settings).');
    const list = read();
    const emp = list.find((e) => e.id === req.employer.id);
    if (Boolean(emp.require2fa) === on) return toTeam(res, on ? 'Two-step sign-in is already required.' : 'Two-step sign-in is already optional.');
    emp.require2fa = on;
    write(list);
    team.audit(req.employer.id, req.employerUser, on ? 'two-step-required' : 'two-step-optional');
    toTeam(res, on ? 'Two-step sign-in is now required. Team members without it are asked to set it up next time they open the portal.' : 'Two-step sign-in is optional again.');
  });

  app.post('/employer/team', requireEmployer, allow('team.manage'), limit('employer-team', 20), sameOrigin, (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 120);
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
    const role = String(req.body.role || '');
    const jobIds = ownJobIds(req, req.body.jobIds);
    const errors = [];
    if (!name) errors.push('Enter their name.');
    if (!EMAIL_RE.test(email)) errors.push('Enter a valid email.');
    if (!ROLE_KEYS.includes(role)) errors.push('Choose a role.');
    // The plan's team seats (subscriptions.js), never more than 50.
    const seats = hooks.seatLimit ? hooks.seatLimit(req.employer) : 50;
    if (team.membersOf(req.employer.id).length >= seats) errors.push(seats < 50 ? `Your plan includes ${seats} team member${seats === 1 ? '' : 's'}. Upgrade under Billing, or remove someone first.` : 'A company can have up to 50 team members.');
    if (errors.length) return teamPage(req, res, { errors, values: { name, email, role } }, 400);
    let user = team.userByEmail(email);
    if (user && team.membership(user.id, req.employer.id)) return toTeam(res, `${email} is already in your team.`);
    const isNew = !user;
    if (!user) user = team.newUser({ email, name });
    team.addMember(req.employer.id, user.id, role, { jobIds, by: req.employerUser.name });
    team.audit(req.employer.id, req.employerUser, 'member-added', `${email} as ${ROLES[role].label}`);
    const who = addressed(req.employer, user);
    if (user.passwordHash) mailer.employerMemberAdded(who, ROLES[role].label, `${baseUrl}/employer/login`, req.employerUser.name);
    else mailer.employerTeamInvite(who, ROLES[role].label, req.employerUser.name, issueLink(user, 'invite', INVITE_HOURS), INVITE_HOURS);
    toTeam(res, isNew || !user.passwordHash ? `Invitation sent to ${email}.` : `${user.name} can now open ${req.employer.company} from their login.`);
  });
  // Only this company's jobs can be assigned.
  function ownJobIds(req, input) {
    const mine = new Set(getJobs().filter((j) => j.employerId === req.employer.id).map((j) => j.id));
    return [...new Set([].concat(input ?? []).map(String))].filter((id) => mine.has(id));
  }
  // The last owner can't be removed or demoted, so a company is never locked out.
  const lastOwner = (m) => m.role === 'owner' && team.owners(m.employerId).length === 1;

  app.post('/employer/team/:id', requireEmployer, allow('team.manage'), limit('employer-team', 40), sameOrigin, (req, res, next) => {
    const m = team.membersOf(req.employer.id).find((x) => x.id === req.params.id);
    if (!m) return next();
    const role = String(req.body.role || m.role);
    if (!ROLE_KEYS.includes(role)) return toTeam(res, 'Choose a role.');
    if (role !== 'owner' && lastOwner(m)) return toTeam(res, 'A company needs at least one owner. Make someone else an owner first.');
    // Nobody changes their own role: another owner does.
    if (m.userId === req.employerUser.id && role !== m.role) return toTeam(res, "You can't change your own role. Ask another owner.");
    team.updateMember(m.id, { role, jobIds: ownJobIds(req, req.body.jobIds) });
    const u = team.userById(m.userId) || {};
    team.audit(req.employer.id, req.employerUser, 'member-changed', `${u.email}: ${ROLES[role].label}`);
    toTeam(res, `Saved ${u.name || 'their'} access.`);
  });
  app.post('/employer/team/:id/remove', requireEmployer, allow('team.manage'), limit('employer-team', 40), sameOrigin, (req, res, next) => {
    const m = team.membersOf(req.employer.id).find((x) => x.id === req.params.id);
    if (!m) return next();
    if (lastOwner(m)) return toTeam(res, 'A company needs at least one owner. Make someone else an owner first.');
    team.removeMember(m.id);
    db.sessions.deleteSubject('employer', subjectOf(m.userId, req.employer.id));
    // They keep nothing from this company, notifications included.
    deps.notify.forgetCompany(`e:${m.userId}`, req.employer.id);
    const u = team.userById(m.userId) || {};
    team.audit(req.employer.id, req.employerUser, 'member-removed', u.email);
    if (m.userId === req.employerUser.id) { res.clearCookie(COOKIE, { path: '/' }); return res.redirect('/employer/login'); }
    toTeam(res, `${u.name || 'They'} no longer ${u.name ? 'has' : 'have'} access to ${req.employer.company}.`);
  });

  // ---------- personal settings: name, mobile verification, password ----------
  function twoStepOf(req) {
    const u = team.userById(req.employerUser.id) || req.employerUser;
    const pending = u.twoFactorPending && u.twoFactorPending.exp > Date.now() ? u.twoFactorPending : null;
    let setup = null;
    if (!u.twoFactor && pending) {
      const url = tf.otpauthUrl({ issuer: site.name || 'Hireriv', account: u.email, secret: pending.secret });
      setup = { qr: tf.qrSvg(url), key: tf.groupSecret(pending.secret), url };
    }
    return { on: Boolean(u.twoFactor), enabledAt: u.twoFactor ? u.twoFactor.enabledAt : '', recoveryLeft: recoveryLeft(u.twoFactor), setup, required: Boolean(req.employer.require2fa), codes: null };
  }
  const settingsPage = (req, res, locals = {}, status = 200) => {
    res.set('Cache-Control', 'no-store');
    const { codes, ...rest } = locals;
    page(res, 'employer-settings', {
      title: 'Your settings', tab: 'settings', user: req.employerUser, msg: String(req.query.msg || ''), smsReady: sms.configured(), codeSent: req.query.code === 'sent', ...rest,
      twoStep: { ...twoStepOf(req), codes: codes || null },
    }, status);
  };
  const toTwoStep = (res, msg) => res.redirect(`/employer/settings?msg=${encodeURIComponent(msg)}#two-step`);
  function issueRecovery(userId) {
    const { codes, hashes } = tf.newRecoveryCodes();
    const u = team.userById(userId);
    u.twoFactor = { ...u.twoFactor, recovery: hashes };
    team.saveUser(u);
    return codes;
  }
  app.post('/employer/settings/two-step/start', requireEmployer, limit('employer-2fa', 20), sameOrigin, (req, res) => {
    const u = team.userById(req.employerUser.id);
    if (u.twoFactor) return toTwoStep(res, 'Two-step sign-in is already on.');
    u.twoFactorPending = { secret: tf.seal(tf.newSecret()), exp: Date.now() + SETUP_MINUTES * 60000 };
    team.saveUser(u);
    toTwoStep(res, 'Scan the QR code with your authenticator app.');
  });
  app.post('/employer/settings/two-step/confirm', requireEmployer, limit('employer-2fa', 20), sameOrigin, (req, res) => {
    const u = team.userById(req.employerUser.id);
    const pending = u.twoFactorPending && u.twoFactorPending.exp > Date.now() ? u.twoFactorPending : null;
    if (u.twoFactor) return toTwoStep(res, 'Two-step sign-in is already on.');
    if (!pending) return toTwoStep(res, 'The set-up timed out. Start again and scan the new QR code.');
    const step = tf.verifyCode(pending.secret, req.body.code);
    if (step === null) return toTwoStep(res, "That code didn't match. Check the app shows a code for this account and try the one showing now.");
    Object.assign(u, { twoFactor: { secret: pending.secret, lastStep: step, recovery: [], enabledAt: now() }, twoFactorPending: null });
    team.saveUser(u);
    const codes = issueRecovery(u.id);
    // Other sessions were opened with only a password: they end.
    endUserSessions(u.id);
    startSession(res, u.id, req.employer.id);
    req.employerUser = team.userById(u.id);
    team.audit(req.employer.id, u, 'two-step-on');
    mailer.employerSecurityNotice(u, 'Two-step sign-in is on', `two-step sign-in is now on for your ${site.name} employer account. After your password you'll enter a code from your authenticator app. Keep your recovery codes somewhere safe.`);
    settingsPage(req, res, { codes, msg: 'Two-step sign-in is on. Save your recovery codes now: they are shown only once.' });
  });
  app.post('/employer/settings/two-step/recovery', requireEmployer, limit('employer-2fa', 20), sameOrigin, (req, res) => {
    if (!req.employerUser.twoFactor) return toTwoStep(res, 'Two-step sign-in is off.');
    if (!useSecondFactor(req.employerUser.id, String(req.body.code || '').slice(0, 40))) return toTwoStep(res, "That code didn't work, so your recovery codes were not changed.");
    const codes = issueRecovery(req.employerUser.id);
    team.audit(req.employer.id, req.employerUser, 'two-step-recovery-codes');
    settingsPage(req, res, { codes, msg: 'New recovery codes made. The old ones no longer work.' });
  });
  app.post('/employer/settings/two-step/off', requireEmployer, limit('employer-2fa', 20), sameOrigin, (req, res) => {
    const u = team.userById(req.employerUser.id);
    if (!u.twoFactor) return toTwoStep(res, 'Two-step sign-in is already off.');
    const requiring = team.membershipsOf(u.id).map((m) => read().find((e) => e.id === m.employerId)).filter((e) => e && e.active && e.require2fa);
    if (requiring.length) return toTwoStep(res, `${requiring[0].company} requires two-step sign-in, so it can't be turned off.`);
    if (!useSecondFactor(u.id, String(req.body.code || '').slice(0, 40))) return toTwoStep(res, "That code didn't work, so two-step sign-in is still on.");
    const fresh = team.userById(u.id);
    Object.assign(fresh, { twoFactor: null, twoFactorPending: null });
    team.saveUser(fresh);
    team.audit(req.employer.id, fresh, 'two-step-off');
    mailer.employerSecurityNotice(fresh, 'Two-step sign-in was turned off', `two-step sign-in was turned off for your ${site.name} employer account, so only your password is needed to sign in. If this wasn't you, change your password straight away.`);
    toTwoStep(res, 'Two-step sign-in turned off.');
  });
  const toSettings = (res, msg, extra = '') => res.redirect(`/employer/settings?msg=${encodeURIComponent(msg)}${extra}`);
  app.get('/employer/settings', requireEmployer, (req, res) => settingsPage(req, res));
  app.post('/employer/settings', requireEmployer, limit('employer-settings', 20), sameOrigin, (req, res) => {
    const u = team.userById(req.employerUser.id);
    const name = String(req.body.name || '').trim().slice(0, 120);
    const phone = String(req.body.phone || '').trim().slice(0, 20);
    if (!name) return toSettings(res, 'Enter your name.');
    if (phone && !PHONE_RE.test(phone)) return toSettings(res, 'Enter a valid mobile number.');
    // A new number needs verifying again.
    if (phone !== u.phone) Object.assign(u, { phone, phoneVerifiedAt: null });
    u.name = name;
    team.saveUser(u);
    toSettings(res, 'Saved.');
  });
  // A 6-digit code by text message; it works once, for 10 minutes.
  const otpKey = (u) => sha(`otp:${u.id}:${u.phone}`);
  app.post('/employer/settings/phone/send', requireEmployer, limit('employer-otp', 5, 60 * 60 * 1000), sameOrigin, (req, res) => {
    const u = req.employerUser;
    if (!PHONE_RE.test(u.phone || '')) return toSettings(res, 'Add your mobile number first.');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    db.sessions.set('employer-otp', otpKey(u), sha(code), Date.now() + OTP_MINUTES * 60000);
    // The same words as job seekers' codes: one approved DLT template covers both.
    sms.send(u.phone, `${code} is your ${site.name} code. It expires in ${OTP_MINUTES} minutes. Never share it with anyone, including ${site.name} staff.`, { code });
    toSettings(res, `We sent a code to ${u.phone}.`, '&code=sent');
  });
  const otpTries = new Map();
  app.post('/employer/settings/phone/verify', requireEmployer, limit('employer-otp-check', 10, 60 * 60 * 1000), sameOrigin, (req, res) => {
    const u = team.userById(req.employerUser.id);
    const s = db.sessions.get('employer-otp', otpKey(u));
    const tries = (otpTries.get(u.id) || 0) + 1;
    otpTries.set(u.id, tries);
    if (!s || tries > 5) { db.sessions.delete('employer-otp', otpKey(u)); return toSettings(res, 'That code has expired. Send a new one.'); }
    const given = String(req.body.code || '').trim();
    if (!/^\d{6}$/.test(given) || !crypto.timingSafeEqual(Buffer.from(sha(given)), Buffer.from(s.subject))) return toSettings(res, 'That code is not right. Check the message and try again.', '&code=sent');
    db.sessions.delete('employer-otp', otpKey(u));
    otpTries.delete(u.id);
    u.phoneVerifiedAt = now();
    team.saveUser(u);
    team.audit(req.employer.id, u, 'mobile-verified');
    toSettings(res, 'Mobile number verified.');
  });
  app.post('/employer/settings/password', requireEmployer, limit('employer-password', 10), sameOrigin, (req, res) => {
    const u = team.userById(req.employerUser.id);
    if (!checkPassword(String(req.body.current || '').slice(0, 200), u.passwordHash)) return toSettings(res, 'Your current password is not right.');
    const problem = passwordProblem(String(req.body.password || ''), String(req.body.confirm || ''));
    if (problem) return toSettings(res, `${problem[0].toUpperCase()}${problem.slice(1)}.`);
    Object.assign(u, { passwordHash: hashPassword(String(req.body.password)), passwordSetAt: now() });
    team.saveUser(u);
    endUserSessions(u.id);
    startSession(res, u.id, req.employer.id);
    team.audit(req.employer.id, u, 'password-changed');
    toSettings(res, 'Password changed. You were signed out on your other devices.');
  });

  // ---------- JSON: the company profile ----------
  const companyJson = (req) => ({
    ok: true,
    company: Object.fromEntries(['id', ...COMPANY_FIELDS].map((k) => [k, req.employer[k] ?? (k === 'hiringLocations' ? [] : '')])),
    verification: verificationOf(req.employer),
    you: { name: req.employerUser.name, email: req.employerUser.email, role: req.member.role, mobileVerified: Boolean(req.employerUser.phoneVerifiedAt) },
    companies: companiesOf(req.employerUser.id).map((x) => ({ id: x.employer.id, company: x.employer.company, role: x.member.role })),
  });
  function patchCompany(req, res) {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
    if (!body) return res.status(400).json({ ok: false, errors: ['send the company details as a JSON object'] });
    const unknown = Object.keys(body).filter((k) => !COMPANY_FIELDS.includes(k));
    if (unknown.length) return res.status(400).json({ ok: false, errors: unknown.map((k) => `${k} can't be changed here`) });
    const r = updateCompany(req, body);
    if (r.errors.length) return res.status(400).json({ ok: false, errors: r.errors });
    req.employer = r.employer;
    res.json(companyJson(req));
  }
  app.get('/api/employers/me', requireEmployerApi, (req, res) => res.json(companyJson(req)));
  app.patch('/api/employers/me', requireEmployerApi, allow('company.edit'), limit('employer-company', 20), sameOrigin, (req, res) => patchCompany(req, res));
  // The same under the client portal's address.
  app.get('/api/client/company-profile', requireEmployerApi, (req, res) => res.json(companyJson(req)));
  app.patch('/api/client/company-profile', requireEmployerApi, allow('company.edit'), limit('employer-company', 20), sameOrigin, (req, res) => patchCompany(req, res));

  // ---------- portal dashboard ----------
  // Jobs this member can see, with applicant counts per stage.
  function visibleJobs(m) {
    return getJobs().filter((j) => j.employerId === m.employerId && can(m, 'job.view', j));
  }
  app.get('/employer', requireEmployer, (req, res) => {
    // Site supervisors work only with the workers they supervise.
    if (req.member.role === 'supervisor') return res.redirect('/employer/workforce');
    if (req.member.role === 'billing') return res.redirect('/employer/billing');
    const emp = req.employer;
    const apps = readSubmissions('applications').filter((a) => !a.duplicateOf);
    const statusOf = (a) => a.status || 'New';
    const myJobs = visibleJobs(req.member).map((j) => {
      const forJob = apps.filter((a) => a.jobId === j.id && !a.withdrawnAt);
      return { ...j, total: forJob.length, fresh: forJob.filter((a) => statusOf(a) === 'New').length, stages: Object.fromEntries(appStatuses.map((s) => [s, forJob.filter((a) => statusOf(a) === s).length])) };
    });
    const count = (s) => myJobs.filter((j) => j.status === s).length;
    const ownIds = new Set(myJobs.filter((j) => j.createdBy === 'employer').map((j) => j.id));
    const nowMs = Date.now();
    const interviews = apps.filter((a) => ownIds.has(a.jobId)).flatMap((a) => (a.interviews || []).filter((iv) => iv.status === 'scheduled' && new Date(iv.at).getTime() > nowMs).map((iv) => ({ ...iv, candidate: a.name, jobTitle: a.jobTitle, appId: a.id })))
      .sort((x, y) => x.at.localeCompare(y.at)).slice(0, 5);
    const requirements = readSubmissions('hire-requests').filter((h) => h.employerId === emp.id);
    // Candidates who called or messaged the hiring contact about the jobs this member runs, newest first.
    const contacted = apps.filter((a) => ownIds.has(a.jobId) && !a.withdrawnAt).flatMap((a) => (a.hrContacts || []).map((c) => ({ ...c, candidate: a.name, jobTitle: a.jobTitle, appId: a.id })))
      .sort((x, y) => y.at.localeCompare(x.at)).slice(0, 8);
    const placements = can(req.member, 'billing.view') ? placementsFor(emp) : [];
    const timesheets = can(req.member, 'timesheets.review') ? timesheetsFor(emp) : [];
    page(res, 'employer-dashboard', {
      title: `${emp.company} · Employer dashboard`, tab: 'dashboard', approved: isApproved(emp), verification: verificationOf(emp), myJobs, requirements, stages: appStatuses,
      counts: { open: count('open'), draft: count('draft'), pending: count('pending'), paused: count('paused'), closed: count('closed'), rejected: count('rejected') },
      newApplicants: myJobs.filter((j) => j.createdBy === 'employer').reduce((n, j) => n + j.fresh, 0), interviews, contacted, followers: req.app.locals.followersOf(emp),
      shortlist: shortlistFor(emp), placements, timesheets,
      decisions: DECISIONS, welcome: req.query.welcome === '1', msg: String(req.query.msg || ''), mobileVerified: Boolean(req.employerUser.phoneVerifiedAt),
      todo: { ...employerTodo.build({ member: req.member, jobs: myJobs, apps, timesheets, placements, now: nowMs }), email: { on: todoEmailOn(req.employerUser.id, emp.id), action: '/employer/todo-email' } },
    });
  });

  // ---------- "What needs you" by email each morning ----------
  // Opt-in, per person and company (collection todo-emails). The list is worked
  // out again from the person's current role when the email goes, and nothing is
  // sent on a day with nothing waiting.
  const TODO_EMAILS = 'todo-emails';
  const sameTodoSub = (s, userId, employerId) => s.as !== 'team' && s.userId === userId && s.employerId === employerId;
  const todoEmailOn = (userId, employerId) => readSubmissions(TODO_EMAILS).some((s) => sameTodoSub(s, userId, employerId));
  app.post('/employer/todo-email', requireEmployer, limit('employer-todo-email', 20), sameOrigin, (req, res) => {
    const on = req.body.email === 'on';
    const userId = req.employerUser.id;
    const employerId = req.employer.id;
    const rest = readSubmissions(TODO_EMAILS).filter((s) => !sameTodoSub(s, userId, employerId));
    writeSubmissions(TODO_EMAILS, on ? [{ id: `te-${crypto.randomUUID()}`, userId, employerId, createdAt: new Date().toISOString() }, ...rest] : rest);
    team.audit(employerId, req.employerUser, on ? 'todo-email-on' : 'todo-email-off');
    res.redirect(303, `/employer?msg=${encodeURIComponent(on ? 'You will get this list by email each morning when something is waiting.' : 'The morning email is off.')}#todo`);
  });
  // The list for someone who asked for the email, from their current role, or null.
  function todoForRecipient(userId, employerId, nowMs = Date.now()) {
    const u = team.userById(userId);
    const m = u && u.active && team.membership(u.id, employerId);
    const emp = m && read().find((e) => e.id === employerId && e.active);
    if (!emp) return null;
    const apps = readSubmissions('applications').filter((a) => !a.duplicateOf);
    const placements = can(m, 'billing.view') ? placementsFor(emp) : [];
    const timesheets = can(m, 'timesheets.review') ? timesheetsFor(emp) : [];
    const todo = employerTodo.build({ member: m, jobs: visibleJobs(m), apps, timesheets, placements, now: nowMs });
    return todo.items.length ? { company: emp.company, items: todo.items } : null;
  }

  // ---------- shortlist sharing (jobs the Hireriv team runs) ----------
  const DECISIONS = ['Interested', 'Maybe', 'Not a fit'];

  // What a client may see about a candidate: no email or phone, so introductions
  // always go through the recruiter.
  const clientView = (a) => {
    const job = getJobs().find((j) => j.id === a.jobId);
    return {
      id: a.id, name: a.name, jobTitle: a.jobTitle, experience: a.experience, location: a.location,
      noticePeriod: a.noticePeriod, skills: a.skills, hasResume: Boolean(a.resume),
      summary: a.shared.summary, sharedAt: a.shared.sharedAt, feedback: a.shared.feedback || null,
      match: skillMatch(a, job),
    };
  };

  app.post('/admin/applications/:id/share', adminAuth, sameOrigin, (req, res, next) => {
    const list = readSubmissions('applications');
    const a = list.find((x) => x.id === req.params.id);
    if (!a) return next();
    const emp = read().find((e) => e.id === req.body.employerId && e.active);
    if (!emp) return res.redirect(adminUrl('applications', 'Pick an active client to share with'));
    const alreadyWithThisClient = a.shared && a.shared.employerId === emp.id;
    a.shared = {
      employerId: emp.id,
      sharedAt: alreadyWithThisClient ? a.shared.sharedAt : now(),
      summary: String(req.body.summary || '').trim().slice(0, 1000),
      feedback: alreadyWithThisClient ? a.shared.feedback : null,
    };
    writeSubmissions('applications', list);
    if (!alreadyWithThisClient) {
      team.audit(emp.id, null, 'candidate-shared', `${a.name} by ${req.admin.name}`);
      for (const m of team.membersOf(emp.id).filter((x) => can(x, 'shortlist.feedback'))) {
        const u = team.userById(m.userId);
        if (u) mailer.candidateShared(addressed(emp, u), a, `${baseUrl}/employer#shortlist`);
      }
    }
    res.redirect(adminUrl('applications', alreadyWithThisClient ? `Updated the summary ${emp.company} sees for ${a.name}` : `Shared ${a.name} with ${emp.company} · client emailed`));
  });

  app.post('/admin/applications/:id/unshare', adminAuth, sameOrigin, (req, res, next) => {
    const list = readSubmissions('applications');
    const a = list.find((x) => x.id === req.params.id);
    if (!a || !a.shared) return next();
    const emp = read().find((e) => e.id === a.shared.employerId);
    delete a.shared;
    writeSubmissions('applications', list);
    res.redirect(adminUrl('applications', `${a.name} is no longer shared${emp ? ` with ${emp.company}` : ''}`));
  });

  const shortlistFor = (emp) =>
    readSubmissions('applications')
      .filter((a) => a.shared && a.shared.employerId === emp.id)
      .sort((x, y) => y.shared.sharedAt.localeCompare(x.shared.sharedAt))
      .map(clientView);

  app.get('/employer/resume/:appId', requireEmployer, allow('shortlist.feedback'), (req, res, next) => {
    const a = readSubmissions('applications').find((x) => x.id === req.params.appId);
    // Only candidates shared with this client, never by guessing ids.
    if (!a || !a.shared || a.shared.employerId !== req.employer.id || !a.resume) return next();
    if (!downloadLinks.valid(req)) return linkExpired(res, '/employer');
    team.audit(req.employer.id, req.employerUser, 'resume-downloaded', `${a.name} (shortlist)`);
    const file = path.basename(a.resume);
    const safeName = `${String(a.name).replace(/[^a-z0-9]+/gi, '-')}-resume${path.extname(file)}`;
    vault.send(res, path.join(uploadsDir, file), safeName, 'Resume');
  });

  app.post('/employer/candidates/:appId/feedback', requireEmployer, allow('shortlist.feedback'), limit('employer-feedback', 60), sameOrigin, (req, res, next) => {
    const list = readSubmissions('applications');
    const a = list.find((x) => x.id === req.params.appId);
    if (!a || !a.shared || a.shared.employerId !== req.employer.id) return next();
    const r = shortlistFeedback(req, a.id, req.body.decision, req.body.comment);
    res.redirect('/employer?msg=' + encodeURIComponent(r.errors ? r.errors.join(' ') : `Thanks! Your feedback on ${r.name} was sent to your account manager.`) + '#shortlist');
  });
  // A client's answer on a shared candidate. A reason is kept with every
  // "Not a fit", and earlier answers stay in the history.
  function shortlistFeedback(req, appId, decisionIn, commentIn) {
    const list = readSubmissions('applications');
    const a = list.find((x) => x.id === appId);
    if (!a || !a.shared || a.shared.employerId !== req.employer.id) return { status: 404, errors: ['candidate not found'] };
    const decision = String(decisionIn || '');
    const comment = String(commentIn || '').trim().slice(0, 1000);
    if (!DECISIONS.includes(decision)) return { status: 400, errors: ['Choose Interested, Maybe or Not a fit.'] };
    if (decision === 'Not a fit' && !comment) return { status: 400, errors: ['Say why they are not a fit, so your recruiter can find better matches.'] };
    if (a.shared.feedback) a.shared.feedbackHistory = [...(a.shared.feedbackHistory || []), a.shared.feedback].slice(-20);
    a.shared.feedback = { decision, comment, by: req.employerUser.name, userId: req.employerUser.id, at: now() };
    writeSubmissions('applications', list);
    team.audit(req.employer.id, req.employerUser, 'shortlist-feedback', `${a.name}: ${decision}${comment ? ` (${comment.slice(0, 120)})` : ''}`);
    mailer.clientFeedback(addressed(req.employer, req.employerUser), a, a.shared.feedback, `${baseUrl}/admin?tab=applications`);
    return { status: 200, name: a.name, feedback: a.shared.feedback };
  }

  const verification = { verifyCompany, declineCompany, requestCompanyInfo, restrictCompany, reinstateCompany, reopenVerification, setPostingHold, verificationDetails, OPEN_CHECKS };
  return { todoForRecipient, verification, hooks, read, write, team, context, attach, currentEmployer, requireEmployer, requireEmployerApi, allow, forbid, shortlistFor, shortlistFeedback, clientView, createClient, DECISIONS, isApproved, verificationOf, addressed, membersWith: (employerId, action, job) => team.membersOf(employerId).filter((m) => can(m, action, job)) };
}

module.exports = { register, hashPassword, checkPassword, validGstin, gstinCheckChar, isFreeEmail, isApproved, parseCompany, verificationOf, INDUSTRIES, COMPANY_SIZES };
