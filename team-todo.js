// What needs someone on the Hireriv team today, on the team dashboard: replies
// nobody has read, candidates left waiting, interviews with no feedback and
// enquiries nobody has called, and hires with no placement recorded (so no
// invoice), joinings whose date passed with nobody confirming them, and for
// people who bill: fees to invoice and invoices past their due date. Only jobs the team runs; a company's own hiring
// is on its own dashboard (employer-todo.js). People who manage others see
// everything; everyone else sees their own work and work nobody owns yet.
// It only points: nobody is moved or sent anything from here.
const agencyRoles = require('./agency-roles');
const ats = require('./ats');
const messages = require('./messages');
const interviews = require('./interviews');
const { lastMove, WAITING_DAYS } = require('./employer-todo');

const DAY = 864e5;
const LABELS = { unread: 'New replies from candidates', waiting: `Waiting over ${WAITING_DAYS} days with no move`, unplaced: 'Hired with no placement recorded' };
// The Interviews tab's own filters (?tab=interviews&todo=feedback|reschedule), not Applications ones.
const FEEDBACK_LABEL = 'Finished interviews with no feedback yet';
const IV_TODO = { feedback: FEEDBACK_LABEL, reschedule: 'Candidates who asked for another interview time' };
// Only the Applications filters above: ?todo=constructor and the like are ignored.
const todoKey = (value) => (Object.hasOwn(LABELS, String(value)) ? String(value) : '');
const ivTodoKey = (value) => (Object.hasOwn(IV_TODO, String(value)) ? String(value) : '');
const CHECKS = {
  unread: (a) => messages.unreadFor(a, 'hiring') > 0,
  // A general resume isn't for a job yet, so it isn't waiting on anyone.
  waiting: (a, now) => a.jobId !== 'general' && ['New', 'Screening'].includes(ats.stageOf(a)) && now - Date.parse(lastMove(a)) >= WAITING_DAYS * DAY,
  // Marked Hired, but nobody recorded the placement, so the fee is never invoiced.
  unplaced: (a, now, placed) => a.status === 'Hired' && !placed.has(a.id),
};
const plural = (n, one, many) => (n === 1 ? one : many);

// What this person is answerable for, given a helper that names each application's owner.
function scopeFor(user, jobs, ownerOf) {
  const companyRuns = new Set(jobs.filter((j) => j.createdBy === 'employer').map((j) => j.id));
  const everyone = agencyRoles.can(user, 'workload.view');
  return (a) => !a.duplicateOf && !a.withdrawnAt && !companyRuns.has(a.jobId) && (everyone || [user.id, ''].includes(ownerOf(a) || ''));
}
// placed: the ids of applications that already have a placement.
// A placement still "Awaiting joining" after its joining date: did they join?
const istToday = (now) => new Date(now + 5.5 * 36e5).toISOString().slice(0, 10);
const joiningUnconfirmed = (p, now = Date.now()) => p.status === 'Awaiting joining' && Boolean(p.joiningDate) && p.joiningDate < istToday(now);
// Whose placements someone answers for: their own and unassigned ones, or all for managers.
const placementScopeFor = (user) => (p) => agencyRoles.can(user, 'workload.view') || [user.id, ''].includes(p.recruiterId || '');
const JOINING_LABEL = 'Joining date passed, joining not confirmed';
// A replacement guarantee ending within two weeks: the last chance to check the
// candidate is settled, while a free replacement is still possible. p is described.
const GUARANTEE_SOON_DAYS = 14;
const guaranteeEndingSoon = (p) => Boolean(p.inGuarantee) && p.guaranteeDaysLeft !== null && p.guaranteeDaysLeft <= GUARANTEE_SOON_DAYS;
const GUARANTEE_LABEL = `Guarantee ends within ${GUARANTEE_SOON_DAYS} days`;
// A monthly contract ending within two weeks, or past its end date and still
// Joined: time to ask the client about extending, replacing or closing it.
const CONTRACT_SOON_DAYS = 14;
const contractEnding = (p, now = Date.now()) => p.feeMode === 'monthly' && p.status === 'Joined' && Boolean(p.contractEnd)
  && p.contractEnd <= new Date(Date.parse(`${istToday(now)}T00:00:00Z`) + CONTRACT_SOON_DAYS * 864e5).toISOString().slice(0, 10);
const CONTRACT_LABEL = `Contract ends within ${CONTRACT_SOON_DAYS} days or has ended`;
const matches = (key, a, inScope, now = Date.now(), placed = new Set()) => Object.hasOwn(CHECKS, key) && inScope(a) && CHECKS[key](a, now, placed);

// money: the Placements tab's own "To invoice" and "Overdue" lists, worked out by the caller.
// timesheets: [{ id, count, month }] for placements whose contract timesheets the team approves (clients not on the portal).
function build({ user, apps, jobs, ownerOf, tabs, enquiries = [], placed = new Set(), placements = [], money = { toInvoice: [], overdue: [] }, timesheets = [], now = Date.now() }) {
  const canWrite = agencyRoles.can(user, 'candidates.message');
  const canEnquire = tabs.includes('hire-requests');
  const seesPlacements = tabs.includes('placements');
  const canDraft = seesPlacements && agencyRoles.can(user, 'invoices.draft');
  const canCollect = seesPlacements && agencyRoles.can(user, 'invoices.issue');
  const items = [];
  const add = (key, count, text, href) => { if (count) items.push({ key, count, text, href }); };
  if (canWrite) {
    const inScope = scopeFor(user, jobs, ownerOf);
    const mine = apps.filter(inScope);
    const of = (key) => mine.filter((a) => CHECKS[key](a, now, placed));
    const hrefFor = (found, key, hash = '') => (found.length === 1 ? `/admin/applications/${found[0].id}${hash}` : `/admin?tab=applications&todo=${key}`);
    const unread = of('unread');
    add('unread', unread.length, plural(unread.length, 'candidate wrote back and is waiting for a reply', 'candidates wrote back and are waiting for a reply'), hrefFor(unread, 'unread', '#messages'));
    const asked = interviews.rescheduleAsked(mine);
    add('reschedule', asked.length, plural(asked.length, 'candidate asked for another interview time', 'candidates asked for another interview time'), asked.length === 1 ? `/admin/applications/${asked[0].app.id}#interviews` : '/admin?tab=interviews&todo=reschedule');
    const due = interviews.feedbackDue(mine);
    add('feedback', due.length, plural(due.length, 'interview finished with no feedback yet', 'interviews finished with no feedback yet'), due.length === 1 ? `/admin/interviews/${due[0].app.id}/${due[0].id}/feedback` : '/admin?tab=interviews&todo=feedback');
    const unplaced = of('unplaced');
    add('unplaced', unplaced.length, `${plural(unplaced.length, 'hire has', 'hires have')} no placement recorded, so the fee can’t be invoiced`, unplaced.length === 1 ? `/admin/applications/${unplaced[0].id}/placement` : '/admin?tab=applications&todo=unplaced');
    const joining = placements.filter((p) => joiningUnconfirmed(p, now) && placementScopeFor(user)(p));
    add('joining', joining.length, `${plural(joining.length, 'joining date has', 'joining dates have')} passed with nobody confirming they joined`, joining.length === 1 ? `/admin/placements/${joining[0].id}/edit` : '/admin?tab=placements&view=joining');
    const ending = placements.filter((p) => guaranteeEndingSoon(p) && placementScopeFor(user)(p));
    add('guarantee', ending.length, `${plural(ending.length, 'guarantee ends', 'guarantees end')} within ${GUARANTEE_SOON_DAYS} days: check the ${plural(ending.length, 'candidate is', 'candidates are')} settled`, '/admin?tab=placements&view=guarantee-ending');
    const contracts = placements.filter((p) => contractEnding(p, now) && placementScopeFor(user)(p));
    add('contracts', contracts.length, `${plural(contracts.length, 'contract ends', 'contracts end')} within ${CONTRACT_SOON_DAYS} days or ${plural(contracts.length, 'has', 'have')} ended: ask the client about extending or replacing`, contracts.length === 1 ? `/admin/placements/${contracts[0].id}/edit` : '/admin?tab=placements&view=contract-ending');
    const waiting = of('waiting');
    add('waiting', waiting.length, `${plural(waiting.length, 'candidate has', 'candidates have')} waited over ${WAITING_DAYS} days without moving on`, hrefFor(waiting, 'waiting'));
  }
  if (canEnquire) {
    const everyone = agencyRoles.can(user, 'workload.view');
    const n = enquiries.filter((h) => everyone || [user.id, ''].includes(h.ownerId || '')).length;
    // The link opens the same enquiries that were counted: for most people, theirs and nobody's.
    add('enquiries', n, plural(n, 'company enquiry hasn’t been called yet', 'company enquiries haven’t been called yet'), `/admin?tab=hire-requests&waiting=1${everyone ? '' : '&owner=open'}`);
  }
  // Billing is the whole business's, so everyone who bills sees all of it, as on the Placements tab.
  if (canDraft) {
    const n = money.toInvoice.length;
    add('to-invoice', n, `${plural(n, 'fee is', 'fees are')} ready to invoice`, '/admin?tab=placements&view=to-invoice');
  }
  if (canCollect) {
    const n = money.overdue.length;
    add('overdue', n, plural(n, 'placement has an invoice past its due date', 'placements have invoices past their due date'), n === 1 ? `/admin/placements/${money.overdue[0].id}/payments` : '/admin?tab=placements&view=overdue');
  }
  // Only an Admin approves timesheets on a client's behalf (timesheets.js requireAdmin).
  const canApprove = seesPlacements && user.role === 'Admin';
  if (canApprove) {
    const n = timesheets.reduce((k, t) => k + t.count, 0);
    add('timesheets', n, `${plural(n, 'contract timesheet is', 'contract timesheets are')} waiting for your approval (client not on the portal)`, timesheets.length === 1 ? `/admin/placements/${timesheets[0].id}/bill?month=${timesheets[0].month}` : '/admin?tab=placements&view=timesheets');
  }
  return { show: canWrite || canEnquire || canDraft || canCollect || canApprove, items };
}

const TIMESHEETS_LABEL = 'Timesheets to approve';

module.exports = { TIMESHEETS_LABEL, contractEnding, CONTRACT_LABEL, build, matches, scopeFor, joiningUnconfirmed, placementScopeFor, JOINING_LABEL, guaranteeEndingSoon, GUARANTEE_LABEL, LABELS, FEEDBACK_LABEL, IV_TODO, ivTodoKey, todoKey };
