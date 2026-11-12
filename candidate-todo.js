// "Things to do" at the top of a job seeker's account: offers waiting for their
// answer, interviews to confirm, interview times to choose from, and replies
// they haven’t read, and contract timesheets to log or fix. Shown only when there is something; it only points.
const messages = require('./messages');

const plural = (n, one, many) => (n === 1 ? one : many);
const upcoming = (iv, now) => iv.status === 'scheduled' && Date.parse(iv.at) + (iv.duration || 0) * 60000 > now;
// An approved offer, not withdrawn, the company still waits on.
const offerToAnswer = (a) => (a.offers || []).some((o) => !o.withdrawnAt && o.approval && o.approval.status === 'approved' && o.response && o.response.status === 'awaiting');
// Interviews with no answer yet (older ones without a confirmation count as confirmed).
const toConfirm = (a, now) => (a.interviews || []).filter((iv) => upcoming(iv, now) && iv.confirmation === 'awaiting');
const timesToChoose = (a, now) => Boolean(a.interviewOptions) && a.interviewOptions.status === 'open' && (a.interviewOptions.slots || []).some((s) => Date.parse(s.at) > now);

// apps: this person's own applications; contracts: timesheets.forCandidate(email).
function build(apps, now = Date.now(), contracts = []) {
  const live = apps.filter((a) => !a.withdrawnAt && !a.duplicateOf);
  const items = [];
  const add = (key, count, text, href) => { if (count) items.push({ key, count, text, href }); };
  const offers = live.filter(offerToAnswer);
  add('offers', offers.length, `${plural(offers.length, 'job offer is', 'job offers are')} waiting for your answer`, '#offers');
  const confirm = live.flatMap((a) => toConfirm(a, now));
  add('confirm', confirm.length, `${plural(confirm.length, 'interview needs', 'interviews need')} you to confirm the time`, '/account/interviews');
  const choose = live.filter((a) => timesToChoose(a, now));
  add('choose', choose.length, `${plural(choose.length, 'company offered', 'companies offered')} interview times for you to choose from`, '/account/interviews');
  const unread = live.filter((a) => messages.unreadFor(a, 'candidate') > 0);
  add('messages', unread.length, `${plural(unread.length, 'company sent you a message', 'companies sent you messages')} you haven’t read`, unread.length === 1 ? `/account/messages/${unread[0].id}` : '/account/messages');
  const fix = contracts.filter((c) => c.rejected);
  const nFix = fix.reduce((n, c) => n + c.rejected, 0);
  add('timesheets-back', nFix, `${plural(nFix, 'timesheet was', 'timesheets were')} sent back to correct`, fix.length === 1 ? `/account/timesheets/${fix[0].id}` : '#contracts');
  const late = contracts.filter((c) => c.missing);
  const nLate = late.reduce((n, c) => n + c.missing, 0);
  add('timesheets', nLate, `${plural(nLate, 'week of work isn’t', 'weeks of work aren’t')} logged on your timesheet yet`, late.length === 1 ? `/account/timesheets/${late[0].id}` : '#contracts');
  return { show: items.length > 0, heading: 'Things to do', items };
}

module.exports = { build, offerToAnswer, toConfirm, timesToChoose };
