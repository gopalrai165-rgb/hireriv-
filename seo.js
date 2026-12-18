// Structured data (schema.org JSON-LD) so jobs show up in Google for Jobs and
// the site gets rich results.

const EMPLOYMENT_TYPES = { 'Full-time': 'FULL_TIME', 'Part-time': 'PART_TIME', Contract: 'CONTRACTOR', Temporary: 'TEMPORARY', 'Daily wage / Gig': 'PER_DIEM', Apprenticeship: 'OTHER', Internship: 'INTERN' };
// Without a closing date, a posting is assumed valid for this long after it was
// posted. Once that has passed, validThrough is left out rather than telling
// Google a job that is still open has expired.
const VALID_DAYS = 60;

// Salary text → a range Google for Jobs understands, or null (e.g. "Competitive").
// "₹14 – 20 LPA" is per year; skilled, factory and field jobs usually pay per month, day or hour:
// "₹16,000 – 20,000 per month", "₹800/day".
const { jobPath } = require('./content');

function parseSalary(text) {
  const s = String(text || '');
  const nums = (s.replace(/(\d),(?=\d)/g, '$1').match(/\d+(?:\.\d+)?/g) || []).map(Number);
  if (!nums.length) return null;
  const range = (scale, unit) => ({ min: Math.round(nums[0] * scale), max: Math.round((nums[1] ?? nums[0]) * scale), unit });
  if (/lpa|lakh/i.test(s)) return range(100000, 'YEAR');
  if (/per\s*month|\/\s*month|monthly/i.test(s)) return range(1, 'MONTH');
  if (/per\s*day|\/\s*day|daily/i.test(s)) return range(1, 'DAY');
  if (/per\s*hour|\/\s*h(?:ou)?r|hourly/i.test(s)) return range(1, 'HOUR');
  return null;
}

function organization(site, baseUrl) {
  const sameAs = Object.values(site.social || {}).filter((u) => /^https?:\/\//.test(u));
  return {
    '@type': 'Organization',
    name: site.name,
    ...(site.company && site.company.operator ? { legalName: site.company.operator } : { legalName: 'Raigozen Private Limited' }),
    url: baseUrl,
    logo: `${baseUrl}/img/hireriv-logo-full.png`,
    ...(sameAs.length ? { sameAs } : {}),
  };
}

// `employer`: a verified employer's own job names that employer; otherwise
// Hireriv is the hiring organisation of record (client names stay confidential).
function jobPosting(job, site, baseUrl, { employer = null } = {}) {
  const assumed = new Date(new Date(job.posted).getTime() + VALID_DAYS * 86400000).toISOString().slice(0, 10);
  const validThrough = job.closesOn ? `${job.closesOn}T23:59:59+05:30` : (assumed >= new Date().toISOString().slice(0, 10) ? assumed : null);
  const remote = job.mode === 'Remote';
  // Pay from its numbers; older jobs without them fall back to the salary text.
  const salary = job.pay
    ? { min: job.pay.min || job.pay.max, max: job.pay.max || job.pay.min, unit: String(job.pay.period).toUpperCase() }
    : job.pay === null ? null : parseSalary(job.salary);
  const description = [
    `<p>${escapeHtml(job.description)}</p>`,
    job.responsibilities.length ? `<p><strong>Responsibilities</strong></p><ul>${job.responsibilities.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>` : '',
    job.skills.length ? `<p><strong>Key skills:</strong> ${escapeHtml(job.skills.join(', '))}</p>` : '',
    (job.qualifications || []).length ? `<p><strong>Qualifications</strong></p><ul>${job.qualifications.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>` : '',
    job.experience ? `<p><strong>Experience:</strong> ${escapeHtml(job.experience)}</p>` : '',
    job.education ? `<p><strong>Education:</strong> ${escapeHtml(job.education)}</p>` : '',
    job.shift ? `<p><strong>Shift:</strong> ${escapeHtml(job.shift)}</p>` : '',
    job.schedule ? `<p><strong>Work schedule:</strong> ${escapeHtml(job.schedule)}</p>` : '',
    (job.eligibility || []).length ? `<p><strong>Who can apply</strong></p><ul>${job.eligibility.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>` : '',
    (job.benefits || []).length ? `<p><strong>Benefits:</strong> ${escapeHtml(job.benefits.join(', '))}</p>` : '',
  ].join('');

  return {
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: job.title,
    description,
    identifier: { '@type': 'PropertyValue', name: site.name, value: job.id },
    datePosted: job.posted,
    ...(validThrough ? { validThrough } : {}),
    employmentType: EMPLOYMENT_TYPES[job.type] || 'OTHER',
    hiringOrganization: employer ? { '@type': 'Organization', name: employer.name, ...(employer.url ? { sameAs: employer.url } : {}) } : organization(site, baseUrl),
    ...(remote
      ? { jobLocationType: 'TELECOMMUTE', applicantLocationRequirements: { '@type': 'Country', name: 'India' } }
      : { jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: job.location, ...(job.address ? { streetAddress: job.address } : {}), addressCountry: 'IN' } } }),
    ...(salary
      ? { baseSalary: { '@type': 'MonetaryAmount', currency: 'INR', value: { '@type': 'QuantitativeValue', minValue: salary.min, maxValue: salary.max, unitText: salary.unit } } }
      : {}),
    ...(job.openings ? { totalJobOpenings: job.openings } : {}),
    ...(job.hours ? { workHours: job.hours } : {}),
    skills: job.skills.join(', '),
    industry: job.category,
    directApply: true,
    url: `${baseUrl}${jobPath(job)}`,
  };
}

function article(post, site, baseUrl) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: post.title,
    description: post.excerpt,
    datePublished: post.date,
    author: { '@type': 'Organization', name: `${site.name} Team` },
    publisher: organization(site, baseUrl),
    mainEntityOfPage: `${baseUrl}/blog/${post.slug}`,
  };
}

function homePage(site, baseUrl, { faqs = [] } = {}) {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      { ...organization(site, baseUrl), '@type': ['Organization', 'EmploymentAgency'], email: site.email, ...(site.phone && !/0{5}/.test(site.phone) ? { telephone: site.phone } : {}), ...(site.address && !/your office address/i.test(site.address) ? { address: { '@type': 'PostalAddress', streetAddress: site.address, ...(/hyderabad/i.test(site.address) ? { addressLocality: 'Hyderabad' } : {}), ...((site.address.match(/[0-9]{6}/) || [])[0] ? { postalCode: site.address.match(/[0-9]{6}/)[0] } : {}), addressCountry: 'IN' } } : {}) },
      {
        '@type': 'WebSite',
        name: site.name,
        url: baseUrl,
        potentialAction: { '@type': 'SearchAction', target: `${baseUrl}/jobs?q={search_term_string}`, 'query-input': 'required name=search_term_string' },
      },
      ...(faqs.length ? [{ '@type': 'FAQPage', mainEntity: faqs.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) }] : []),
    ],
  };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Safe to drop inside <script type="application/ld+json">: no "</script>" breakout.
const toJsonLd = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c');

function sitemap(baseUrl, { jobs, posts, staticPaths }) {
  const today = new Date().toISOString().slice(0, 10);
  const url = (loc, lastmod) => `  <url><loc>${escapeHtml(baseUrl + loc)}</loc><lastmod>${lastmod}</lastmod></url>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...staticPaths.map((p) => url(p, today)),
    ...jobs.map((j) => url(jobPath(j), String(j.updatedAt || j.posted).slice(0, 10))),
    ...posts.map((p) => url(`/blog/${p.slug}`, p.date)),
    '</urlset>',
  ].join('\n');
}

function breadcrumbs(baseUrl, trail) {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: trail.map(([name, path], i) => ({ '@type': 'ListItem', position: i + 1, name, item: baseUrl + path })),
  };
}

// A service page: the service itself, its FAQ (eligible for FAQ rich results) and breadcrumbs.
function servicePage(service, site, baseUrl) {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'Service', name: service.name, serviceType: service.name, description: service.intro, provider: organization(site, baseUrl), areaServed: { '@type': 'Country', name: 'India' }, url: `${baseUrl}/services/${service.slug}` },
      { '@type': 'FAQPage', mainEntity: service.faqs.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
      breadcrumbs(baseUrl, [['Home', '/'], ['Services', '/services'], [service.name, `/services/${service.slug}`]]),
    ],
  };
}

// A list of jobs for job seekers (a kind of work or an industry).
function jobLandingPage(page, path, trail, baseUrl, jobs) {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'CollectionPage', name: page.name, description: page.description, url: baseUrl + path,
        ...(jobs.length ? { mainEntity: { '@type': 'ItemList', itemListElement: jobs.map((j, i) => ({ '@type': 'ListItem', position: i + 1, url: `${baseUrl}${jobPath(j)}`, name: j.title })) } } : {}) },
      breadcrumbs(baseUrl, trail),
    ],
  };
}
const jobBreadcrumbs = (job, baseUrl) => ({ '@context': 'https://schema.org', ...breadcrumbs(baseUrl, [['Home', '/'], ['Jobs', '/jobs'], [job.title, jobPath(job)]]) });

function industryPage(industry, baseUrl) {
  return { '@context': 'https://schema.org', ...breadcrumbs(baseUrl, [['Home', '/'], ['Industries', '/industries'], [industry.name, `/industries/${industry.slug}`]]) };
}

module.exports = { jobPosting, article, homePage, toJsonLd, sitemap, parseSalary, servicePage, industryPage, jobLandingPage, jobBreadcrumbs, breadcrumbs };
