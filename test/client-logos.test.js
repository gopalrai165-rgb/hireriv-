// Step 240: client logos. An Admin adds a logo in Settings, only with the
// client's permission; it shows as "Companies that hire with Hireriv" on the
// homepage, /hire and /employers, and nothing shows while there are none.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { startServer } = require('./helpers');
const { imageType, imageSize } = require('../client-logos');

// A real PNG of the given size (one colour), built here so no file is needed.
function png(width, height) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height, 0x40);
  for (let y = 0; y < height; y++) raw[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

let srv; let admin;
before(async () => { srv = await startServer(); admin = await srv.adminLogin(); });
after(() => srv && srv.stop());

const page = async (p, cookie) => (await srv.request(p, { cookie })).text();
function add(fields, file = png(200, 60), filename = 'logo.png', type = 'image/png') {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append('logo', new Blob([file], { type }), filename);
  return srv.request('/admin/client-logos', { method: 'POST', body: fd, cookie: admin });
}
const msgOf = (res) => decodeURIComponent((res.headers.get('location') || '').replace(/^.*msg=([^#]*).*$/, '$1'));

test('image checks: real PNG, JPEG and WebP only, with their size', () => {
  const p = png(320, 90);
  assert.equal(imageType(p), 'image/png');
  assert.deepEqual(imageSize(p, 'image/png'), { width: 320, height: 90 });
  assert.equal(imageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), null);
  assert.equal(imageType(Buffer.from('GIF89a................')), null);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xc0, 0, 17, 8, 0, 50, 0, 150, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  assert.equal(imageType(jpeg), 'image/jpeg');
  assert.deepEqual(imageSize(jpeg, 'image/jpeg'), { width: 150, height: 50 });
});

test('with no logos the strip is hidden on every page, and Settings says so', async () => {
  for (const p of ['/', '/hire', '/employers']) assert.doesNotMatch(await page(p), /Companies that hire with/, p);
  const settings = await page('/admin?tab=settings', admin);
  assert.match(settings, /id="client-logos"/);
  assert.match(settings, /No client logos yet, so the strip is hidden on the site\./);
  assert.match(settings, /enctype="multipart\/form-data"/);
});

test('a logo needs a name, a real image and the client\'s permission', async () => {
  assert.match(msgOf(await add({ name: 'Nova Foods', permission: '1' }, null)), /the logo file/);
  assert.match(msgOf(await add({ name: '', permission: '1' })), /the company name/);
  assert.match(msgOf(await add({ name: 'Nova Foods' })), /client agreed/);
  assert.match(msgOf(await add({ name: 'Nova Foods', permission: '1' }, Buffer.from('<svg><script>alert(1)</script></svg>'), 'logo.png', 'image/png')), /PNG, JPEG or WebP/);
  assert.match(msgOf(await add({ name: 'Nova Foods', permission: '1', link: 'http://nova.example' })), /https:\/\//);
  assert.match(msgOf(await add({ name: 'Nova Foods', permission: '1' }, Buffer.alloc(400 * 1024, 1))), /under 300 KB/);
  assert.equal(srv.records('client-logos').length, 0);
  const res = await srv.request('/admin/client-logos', { method: 'POST', body: new FormData(), headers: { origin: 'https://evil.example' }, cookie: admin });
  assert.notEqual(res.status, 303, 'another site cannot add one');
  const anon = await srv.request('/admin/client-logos', { method: 'POST', body: new FormData() });
  assert.ok([302, 401, 403].includes(anon.status), 'signed out: refused');
});

test('an added logo shows on the homepage, /hire and /employers, and is served safely', async () => {
  const res = await add({ name: 'Nova Foods & Co', link: 'https://nova.example', permission: '1' }, png(240, 80));
  assert.equal(res.status, 303);
  assert.match(msgOf(res), /Nova Foods & Co's logo is on the site/);
  const [logo] = srv.records('client-logos');
  assert.equal(logo.width, 240);
  assert.equal(logo.permission.confirmedBy.length > 0, true);
  for (const p of ['/', '/hire', '/employers']) {
    const html = await page(p);
    assert.match(html, /Companies that hire with Hireriv/, p);
    assert.match(html, new RegExp(`<a href="https://nova.example/" target="_blank" rel="noopener nofollow"><img src="/client-logos/${logo.id}\\.png" alt="Nova Foods &amp; Co" width="240" height="80" loading="lazy"`), p);
  }
  const img = await srv.request(`/client-logos/${logo.id}.png`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(img.headers.get('content-security-policy'), "default-src 'none'");
  assert.deepEqual(Buffer.from(await img.arrayBuffer()).subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal((await srv.request('/client-logos/0123456789abcdef.png')).status, 404);
  assert.match(msgOf(await add({ name: 'nova foods & co', permission: '1' })), /already on the list/);
});

test('logos can be reordered and removed; the strip goes with the last one', async () => {
  await add({ name: 'Second Co', permission: '1' });
  const order = () => srv.records('client-logos').sort((a, b) => a.order - b.order).map((l) => l.name);
  assert.deepEqual(order(), ['Nova Foods & Co', 'Second Co']);
  const second = srv.records('client-logos').find((l) => l.name === 'Second Co');
  await srv.request(`/admin/client-logos/${second.id}/move`, { method: 'POST', form: { direction: 'up' }, cookie: admin });
  assert.deepEqual(order(), ['Second Co', 'Nova Foods & Co']);
  for (const l of srv.records('client-logos')) assert.equal((await srv.request(`/admin/client-logos/${l.id}/remove`, { method: 'POST', form: {}, cookie: admin })).status, 303);
  assert.equal(srv.records('client-logos').length, 0);
  assert.doesNotMatch(await page('/'), /Companies that hire with/);
});

test('no more than 12 logos', async () => {
  for (let i = 0; i < 12; i++) assert.equal((await add({ name: `Client ${i}`, permission: '1' })).status, 303);
  assert.match(msgOf(await add({ name: 'Client 13', permission: '1' })), /up to 12 logos/);
  assert.doesNotMatch(await page('/admin?tab=settings', admin), /action="\/admin\/client-logos" enctype/, 'the add form goes when full');
});
