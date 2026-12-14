// Tes end-to-end: pakai logika signature yang sama persis dengan server.js aplikasi utama.
process.env.MOCK_PORT = 4100; process.env.MOCK_PUBLIC_URL = 'http://localhost:4100';
process.env.DOKU_CLIENT_ID = 'MCH-T'; process.env.DOKU_SECRET_KEY = 'SK-T';
process.env.NOTIFY_URL = 'http://localhost:4101/api/doku/notify';
const crypto = require('crypto'), express = require('express'), assert = require('assert');
const CID = 'MCH-T', DSEC = 'SK-T';
const { app } = require('../mock-doku/server');

// ===== salinan dokuSig dari server.js aplikasi utama =====
function dokuSig(rid, ts, path, body) {
  const digest = crypto.createHash('sha256').update(body).digest('base64');
  const c = `Client-Id:${CID}\nRequest-Id:${rid}\nRequest-Timestamp:${ts}\nRequest-Target:${path}\nDigest:${digest}`;
  return 'HMACSHA256=' + crypto.createHmac('sha256', DSEC).update(c).digest('base64');
}
(async () => {
  let got; // receiver webhook, meniru NOTIFY_PATH di app utama
  const rx = express();
  rx.use(express.json({ verify: (r, _, b) => (r.raw = b) }));
  rx.post('/api/doku/notify', (req, res) => {
    const h = req.headers, sig = dokuSig(h['request-id'], h['request-timestamp'], '/api/doku/notify', req.raw);
    got = { valid: sig === h.signature, body: req.body }; res.sendStatus(200);
  });
  const s1 = app.listen(4100), s2 = rx.listen(4101);
  await fetch('http://localhost:4100/_debug/reset', { method: 'POST' });

  const path = '/checkout/v1/payment', inv = 'INV-' + Date.now();
  const body = JSON.stringify({ order: { amount: 150000, invoice_number: inv, callback_url: 'http://localhost:3000/?paid=' + inv },
    payment: { payment_due_date: 60 }, customer: { name: 'Mba Penyewa', email: 'penyewa@apt.test' } });
  const rid = crypto.randomUUID(), ts = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const headers = { 'Content-Type': 'application/json', 'Client-Id': CID, 'Request-Id': rid, 'Request-Timestamp': ts, Signature: dokuSig(rid, ts, path, body) };

  let r = await fetch('http://localhost:4100' + path, { method: 'POST', headers, body });
  let j = await r.json();
  assert.equal(r.status, 200); const url = j.response.payment.url;
  assert(url.includes('/pay/')); console.log('OK checkout ->', url);

  r = await fetch('http://localhost:4100' + path, { method: 'POST', headers: { ...headers, Signature: 'HMACSHA256=salah' }, body });
  assert.equal(r.status, 401); console.log('OK signature salah ditolak');

  r = await fetch(url, { method: 'POST', redirect: 'manual', body: 'method=mandiri&action=choose', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(r.status, 302);
  const details = await (await fetch(new URL(r.headers.get('location'), url))).text();
  assert(details.includes('Nomor virtual account') && details.includes('Cara membayar'));
  r = await fetch(new URL(r.headers.get('location'), url), { method: 'POST', redirect: 'manual', body: 'method=mandiri&action=success', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(r.status, 302); assert(got && got.valid, 'webhook signature harus valid');
  assert.equal(got.body.transaction.status, 'SUCCESS'); assert.equal(got.body.order.invoice_number, inv);
  console.log('OK webhook SUCCESS diterima & signature valid');
  console.log('\nSemua tes lolos.'); s1.close(); s2.close(); process.exit(0);
})().catch(e => { console.error('GAGAL:', e); process.exit(1); });
