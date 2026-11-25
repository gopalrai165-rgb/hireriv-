// Starts the real server on a spare port with its own throwaway database,
// uploads folder and email outbox, so tests never touch data/.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const ADMIN_PASS = 'test-owner-password';

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });

// `seed` pre-fills collections (e.g. { jobs: [...] }) before the server starts.
// The test jobs in test/fixtures/jobs.json load as real jobs (so tests can apply to
// them) unless `sampleJobs` is set, which starts like a fresh install (no jobs).
// Unlinked test vacancies are verified by Hireriv unless a fixture opts out.
async function startServer(env = {}, seed = {}, { sampleJobs = false, startSeconds = 10, restoreFrom } = {}) {
  if (!seed.jobs && !sampleJobs && !restoreFrom) {
    const starter = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'jobs.json'), 'utf8'));
    seed = { ...seed, jobs: starter.map((j) => ({ ...j, sample: false })) };
  }
  if (seed.jobs) seed = { ...seed, jobs: seed.jobs.map((j) => ({ verifiedByHireriv: true, ...j })) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hireriv-test-'));
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const paths = { dir, db: path.join(dir, 'test.db'), uploads: path.join(dir, 'uploads'), outbox: path.join(dir, 'outbox') };
  fs.mkdirSync(paths.uploads, { recursive: true });
  if (restoreFrom) {
    const manifest = JSON.parse(fs.readFileSync(restoreFrom.replace(/\.db$/, '.uploads.json'), 'utf8'));
    fs.copyFileSync(restoreFrom, paths.db);
    require('../backups').restoreUploads(manifest, path.join(path.dirname(restoreFrom), 'uploads'), paths.uploads);
  } else if (Object.keys(seed).length) {
    const store = require('../db').open(paths.db);
    for (const [collection, list] of Object.entries(seed)) store.replaceAll(collection, list);
    store.close();
  }
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DB_FILE: paths.db, UPLOADS_DIR: paths.uploads, OUTBOX_DIR: paths.outbox,
      ADMIN_PASS, SITE_URL: '', SMTP_HOST: '', NODE_ENV: 'test', TRUST_PROXY: '', DATABASE_URL: '', PG_SCHEMA: '', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });

  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch (e) { /* not listening yet */ }
    if (child.exitCode !== null || i > startSeconds * 10) throw new Error(`Server did not start:\n${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }

  const server = {
    base,
    paths,
    output: () => output,
    // Requests a browser would make from this site (forms pass the same-origin check).
    async request(urlPath, { method = 'GET', form, body, cookie, headers = {} } = {}) {
      const h = { origin: base, ...headers };
      if (cookie) h.cookie = cookie;
      if (form) {
        h['content-type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams(form).toString();
      }
      const res = await fetch(base + urlPath, { method, body, headers: h, redirect: 'manual' });
      return res;
    },
    cookieFrom: (res) => (res.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; '),
    // Read-only peek at what the app stored.
    records(collection) {
      const db = new DatabaseSync(paths.db, { readOnly: true });
      try {
        return db.prepare('SELECT data FROM records WHERE collection = ? ORDER BY pos').all(collection).map((r) => JSON.parse(r.data));
      } finally {
        db.close();
      }
    },
    emails() {
      if (!fs.existsSync(paths.outbox)) return [];
      return fs.readdirSync(paths.outbox).sort().map((f) => fs.readFileSync(path.join(paths.outbox, f), 'utf8'));
    },
    // Emails are written in the background after the response is sent.
    async waitForEmail(match, timeoutMs = 5000) {
      for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
        const found = server.emails().find(match);
        if (found) return found;
      }
      throw new Error('expected email was not sent');
    },
    // Verifies a signed-in employer's mobile with the code from the outbox.
    async verifyEmployerMobile(cookie, headers = {}) {
      const codes = () => server.emails().filter((m) => /\d{6} is your .* code\./.test(m));
      const before = codes().length;
      const sent = await server.request('/employer/settings/phone/send', { method: 'POST', form: {}, cookie, headers });
      if (sent.status !== 302) throw new Error(`sending the code failed: ${sent.status}`);
      for (const end = Date.now() + 5000; codes().length === before && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
      const all = codes();
      if (all.length === before) throw new Error('no code was sent');
      const code = all[all.length - 1].match(/(\d{6}) is your/)[1];
      const res = await server.request('/employer/settings/phone/verify', { method: 'POST', form: { code }, cookie, headers });
      if (!/verified\./i.test(decodeURIComponent(res.headers.get('location') || ''))) throw new Error(`verifying failed: ${res.headers.get('location')}`);
    },
    // Re-enters the password before a sensitive action (security.js); lasts 10 minutes.
    async confirm(cookie, password = ADMIN_PASS, code = '') {
      const res = await server.request('/admin/confirm', { method: 'POST', cookie, form: { password, code, next: '/admin' } });
      if (res.status !== 303) throw new Error(`confirming failed: ${res.status}`);
    },
    async adminLogin() {
      const res = await server.request('/admin/login', { method: 'POST', form: { login: 'admin', password: ADMIN_PASS, next: '/admin' } });
      if (res.status !== 302) throw new Error(`admin login failed: ${res.status}`);
      return server.cookieFrom(res);
    },
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise((r) => child.once('exit', r));
        child.kill();
        await exited;
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
  return server;
}

// A tiny file with a resume's extension. It has no readable text, which the
// app handles like a scanned PDF.
function resumeForm(fields, filename = 'resume.pdf') {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append('resume', new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), filename);
  return fd;
}

// Decode a quoted-printable .eml body enough to find links in it.
const decodeEmail = (eml) => eml.replace(/=\r?\n/g, '').replace(/=3D/g, '=');

module.exports = { startServer, resumeForm, decodeEmail, ADMIN_PASS };
