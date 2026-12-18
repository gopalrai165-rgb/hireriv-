// Client logos (Step 240): "Companies that hire with us", the social proof an
// agency's visitors look for. An Admin adds each logo in Settings, only with the
// client's permission (a tick confirms it). With no logos the strip is hidden
// everywhere, as with testimonials: never placeholder or made-up brands.
//
// Logos are small, public images, so they are kept in the database (backed up
// with it) rather than in the uploads folder, whose files are encrypted. Only
// PNG, JPEG and WebP are taken, checked by their first bytes; SVG is refused,
// since it can carry script. They are served with their own type, nosniff and
// a CSP that allows nothing else.
const crypto = require('crypto');
const multer = require('multer');

const COLLECTION = 'client-logos';
const MAX_LOGOS = 12;
const MAX_BYTES = 300 * 1024;
const line = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

// The image type from its first bytes, or null.
function imageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// Width and height from the image header, so the page reserves the right space.
function imageSize(buf, type) {
  try {
    if (type === 'image/png') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (type === 'image/jpeg') {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        // Start-of-frame markers carry the size (not DHT c4, JPG c8 or DAC cc).
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        i += 2 + len;
      }
    }
    if (type === 'image/webp') {
      const kind = buf.toString('ascii', 12, 16);
      if (kind === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (kind === 'VP8L') { const b = buf.readUInt32LE(21); return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) }; }
      if (kind === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
  } catch (e) { /* a broken header: no size */ }
  return null;
}

function safeLink(value) {
  const v = line(value, 300);
  if (!v) return { link: '' };
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' || u.username || u.password) return { error: 'The website link must start with https://' };
    return { link: u.href };
  } catch (e) {
    return { error: 'The website link must be a full address starting with https://' };
  }
}

function register(app, deps) {
  const { db, team, adminAuth, requireAdmin, sameOrigin, limit } = deps;
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1, fields: 10 } });
  const all = () => [...db.all(COLLECTION)].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.addedAt).localeCompare(String(b.addedAt)));
  // What pages need: never the image bytes.
  const list = () => all().map(({ id, name, link, width, height, type }) => ({ id, name, link, width, height, src: `/client-logos/${id}` + (type === 'image/png' ? '.png' : type === 'image/webp' ? '.webp' : '.jpg') }));
  const back = (res, msg) => res.redirect(303, `/admin?tab=settings&msg=${encodeURIComponent(msg)}#client-logos`);

  app.post('/admin/client-logos', adminAuth, requireAdmin, limit('client-logos', 30), sameOrigin, (req, res) => {
    upload.single('logo')(req, res, (err) => {
      if (err) return back(res, err.code === 'LIMIT_FILE_SIZE' ? `The logo must be under ${MAX_BYTES / 1024} KB.` : 'The logo could not be read. Please try again.');
      const name = line(req.body.name, 80);
      const { link, error } = safeLink(req.body.link);
      const file = req.file;
      const type = file && imageType(file.buffer);
      const problems = [];
      if (!name) problems.push('the company name');
      if (!file) problems.push('the logo file');
      else if (!type) problems.push('a PNG, JPEG or WebP image (SVG and other files are not accepted)');
      if (req.body.permission !== '1') problems.push('a tick to confirm the client agreed to show their logo');
      if (problems.length) return back(res, `Not added. Please give ${problems.join(', ')}.`);
      if (error) return back(res, `Not added. ${error}`);
      const current = all();
      if (current.length >= MAX_LOGOS) return back(res, `Not added: there can be up to ${MAX_LOGOS} logos. Remove one first.`);
      if (current.some((l) => l.name.toLowerCase() === name.toLowerCase())) return back(res, `Not added: ${name} is already on the list.`);
      const size = imageSize(file.buffer, type) || {};
      const doc = {
        id: crypto.randomBytes(8).toString('hex'), name, link, type, data: file.buffer.toString('base64'),
        width: size.width > 0 ? size.width : null, height: size.height > 0 ? size.height : null,
        order: current.length ? Math.max(...current.map((l) => l.order ?? 0)) + 1 : 0,
        addedAt: new Date().toISOString(), addedBy: req.admin.name, permission: { confirmedBy: req.admin.name, at: new Date().toISOString() },
      };
      db.prepend(COLLECTION, doc);
      team.log(req.admin, 'Added a client logo', name);
      back(res, `${name}'s logo is on the site.`);
    });
  });

  app.post('/admin/client-logos/:id/remove', adminAuth, requireAdmin, sameOrigin, (req, res) => {
    const logo = db.where(COLLECTION, 'id', String(req.params.id))[0];
    if (!logo) return back(res, 'That logo was already removed.');
    db.remove(COLLECTION, [logo.id]);
    team.log(req.admin, 'Removed a client logo', logo.name);
    back(res, `${logo.name}'s logo was removed.`);
  });

  // One place earlier or later in the strip.
  app.post('/admin/client-logos/:id/move', adminAuth, requireAdmin, sameOrigin, (req, res) => {
    const logos = all();
    const i = logos.findIndex((l) => l.id === String(req.params.id));
    const j = i + (req.body.direction === 'up' ? -1 : 1);
    if (i === -1 || j < 0 || j >= logos.length) return back(res, 'Nothing to move.');
    [logos[i], logos[j]] = [logos[j], logos[i]];
    logos.forEach((l, n) => { if (l.order !== n) db.update(COLLECTION, { ...l, order: n }); });
    back(res, 'The order was changed.');
  });

  app.get('/client-logos/:file', (req, res, next) => {
    const m = /^([a-f0-9]{16})\.(png|jpg|webp)$/.exec(req.params.file);
    const logo = m && db.where(COLLECTION, 'id', m[1])[0];
    if (!logo) return next();
    res.set({ 'Content-Type': logo.type, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Cache-Control': 'public, max-age=86400' });
    res.send(Buffer.from(logo.data, 'base64'));
  });

  return { list, MAX_LOGOS, MAX_BYTES };
}

module.exports = { register, imageType, imageSize, MAX_LOGOS, MAX_BYTES };
