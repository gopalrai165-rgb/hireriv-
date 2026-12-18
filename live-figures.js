// Live figures (Step 241): the homepage and About numbers from the site's own
// records, for an owner who turns them on in Settings, instead of typing them.
// A figure shows only once it is big enough to be worth saying (MIN), and it is
// rounded down ("130+" for 137), so the site never claims more than it has.
// Figures typed in Settings always win: live ones are used only when none are.
const MIN = 10;
const JOINED = ['Joined', 'Contract ended', 'Left in guarantee'];

// 7 -> null, 10..99 -> down to 5 ("35+"), 100..999 -> down to 10, 1000+ -> down to 100.
function roundDown(n) {
  if (!Number.isFinite(n) || n < MIN) return null;
  const step = n < 100 ? 5 : n < 1000 ? 10 : 100;
  return Math.floor(n / step) * step;
}

// Every figure with its exact count, so Settings can show what would appear.
function measure({ jobs = [], placements = [], candidates = [], isPublicJob = () => true }) {
  const realJobs = jobs.filter((j) => j.sample !== true && j.localTestData !== true && isPublicJob(j));
  const placed = placements.filter((p) => JOINED.includes(p.status));
  const companies = new Set(placed.map((p) => String(p.employerId || p.company || '').trim().toLowerCase()).filter(Boolean));
  return [
    { key: 'jobs', label: 'Jobs posted', count: realJobs.length },
    { key: 'placed', label: 'Candidates placed', count: placed.length },
    { key: 'companies', label: 'Companies hired through us', count: companies.size },
    { key: 'seekers', label: 'Job seekers registered', count: candidates.length },
  ].map((f) => ({ ...f, value: roundDown(f.count) }));
}

// The figures pages show: typed ones first; otherwise live ones that are big enough.
function figuresFor(site, live) {
  const typed = (site.stats || []).filter((s) => s.value > 0);
  if (typed.length) return typed;
  if (!site.liveFigures) return [];
  return live().filter((f) => f.value !== null).map((f) => ({ value: f.value, suffix: '+', label: f.label }));
}

module.exports = { MIN, roundDown, measure, figuresFor };
