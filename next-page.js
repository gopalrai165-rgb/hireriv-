// Where to go after signing in (?next=): only pages on this site under one of
// the given paths. Anything else (other sites, "//host", backslashes, sign-in
// pages) is dropped.
function nextUnder(value, prefixes, blocked) {
  const s = String(value || '');
  if (!s || s.length > 300 || s[0] !== '/' || s.startsWith('//') || /[\\\s\x00-\x1f]/.test(s)) return '';
  let u;
  try { u = new URL(s, 'http://hireriv.invalid'); } catch (e) { return ''; }
  if (u.host !== 'hireriv.invalid') return '';
  if (!prefixes.some((x) => u.pathname === x || u.pathname.startsWith(`${x}/`))) return '';
  if (blocked.test(u.pathname)) return '';
  return u.pathname + u.search + u.hash;
}

const candidateNext = (value) => nextUnder(value, ['/account', '/jobs', '/saved', '/candidate', '/notifications'], /^\/(account|candidate)\/(login|logout|verify|reset|forgot|register|delete)/);
const employerNext = (value) => nextUnder(value, ['/employer', '/developers', '/notifications'], /^\/employer\/(login|logout|verify|setup|reset|forgot|register|switch)/);

module.exports = { candidateNext, employerNext };
