// E2E: jalankan start.js sungguhan (app + mock) di port lain & DB sementara.
const { spawn } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), assert = require('assert');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'solvera-')), A = 'http://localhost:3100';
const child = spawn('node', [path.join(__dirname, '..', 'start.js')], { cwd: tmp,
  env: { ...process.env, PORT: '3100', MOCK_PORT: '4100', BASE_URL: A, MOCK_PUBLIC_URL: 'http://localhost:4100', USE_REAL_DOKU: 'false', DOKU_CLIENT_ID: '', DOKU_SECRET_KEY: '' } });
let out = ''; child.stdout.on('data', d => (out += d)); child.stderr.on('data', d => (out += d));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const call = async (p, tok, m = 'GET', b) => { const r = await fetch(A + '/api' + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: b && JSON.stringify(b) }); return { s: r.status, j: await r.json() }; };
const login = async e => (await call('/login', '', 'POST', { email: e, password: 'password123' })).j;
(async () => {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(A + '/api/ping')).ok) break } catch {} await sleep(250); }
  assert(out.includes('AKTIF'), 'aplikasi harus keluar dari MODE DEMO\n' + out);
  const fin = await login('finance'), pen = await login('penyewa');
  const units = (await call('/units', fin.token)).j;
  await call('/invoices', fin.token, 'POST', { unit_id: units[0].id, payer_id: pen.user.id, descr: 'IPL E2E', amount: 850000, due: '2099-12-31' });
  const inv = (await call('/invoices', pen.token)).j.find(i => i.descr === 'IPL E2E');
  assert.equal(inv.status, 'Belum Dibayar');

  const pay = await call(`/invoices/${inv.id}/pay`, pen.token, 'POST');
  assert.equal(pay.s, 200, JSON.stringify(pay.j)); assert(pay.j.url.startsWith('http://localhost:4100/pay/'));
  console.log('OK checkout via mock ->', pay.j.url);

  const html = await (await fetch(pay.j.url)).text();
  assert(html.includes('Lanjutkan') && html.includes('850.000')); console.log('OK halaman pilih metode tampil');

  const choose = async method => fetch(pay.j.url, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `method=${method}&action=choose` });
  let step = await choose('qris');
  assert.equal(step.status, 302);
  let detailUrl = new URL(step.headers.get('location'), pay.j.url).href;
  let detail = await (await fetch(detailUrl)).text();
  assert(detail.includes('data:image/png;base64,') && detail.includes('QRIS simulasi')); console.log('OK QRIS dibuat untuk checkout');

  await fetch(pay.j.url + '?choose=1');
  step = await choose('bca');
  detailUrl = new URL(step.headers.get('location'), pay.j.url).href;
  detail = await (await fetch(detailUrl)).text();
  assert(detail.includes('Nomor virtual account') && detail.includes('Cara membayar'));
  assert.match(detail, /<div class="va">[0-9]{16}<\/div>/); console.log('OK VA dan instruksi pembayaran tampil');

  await fetch(pay.j.url + '?choose=1');
  step = await choose('card');
  detailUrl = new URL(step.headers.get('location'), pay.j.url).href;
  detail = await (await fetch(detailUrl)).text();
  assert(detail.includes('Nama pemegang kartu') && detail.includes('card-number') && detail.includes('card-expiry') && detail.includes('card-cvv'));
  assert(!/<input id="card-number"[^>]*name=/.test(detail), 'data kartu tidak boleh ikut terkirim');
  console.log('OK form kartu demo tidak mengirim field kartu');

  await fetch(pay.j.url + '?choose=1');
  step = await choose('qris');
  const r = await fetch(new URL(step.headers.get('location'), pay.j.url).href, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'method=qris&action=success' });
  assert.equal(r.status, 302); assert(r.headers.get('location').includes('?paid=' + inv.no)); console.log('OK redirect ke', r.headers.get('location'));

  const after = (await call('/invoices', pen.token)).j.find(i => i.id === inv.id);
  assert.equal(after.status, 'Lunas', 'webhook harus menandai Lunas'); console.log('OK invoice Lunas via webhook');
  const rep = (await call('/reports', fin.token)).j; assert(rep.live.paid >= 850000); console.log('OK laporan dana ikut terupdate');

  const clean = await call('/tickets', pen.token, 'POST', { category: 'Kebersihan', location: 'Area Umum', descr: 'E2E cleaning' });
  const facility = await call('/tickets', pen.token, 'POST', { category: 'Perbaikan Teknis', location: 'Area Umum', descr: 'E2E facility' });
  assert.equal(clean.s, 200); assert.equal(facility.s, 200);
  const ops = await login('operasional');
  const noBranch = await call('/tickets', ops.token);
  assert.equal(noBranch.s, 400, 'operasional wajib memilih cabang');
  const cleanQueue = (await call('/tickets?branch=cleaning', ops.token)).j;
  const facilityQueue = (await call('/tickets?branch=facility', ops.token)).j;
  assert(cleanQueue.some(t => t.id === clean.j.id) && cleanQueue.every(t => t.queue === 'cleaning'));
  assert(facilityQueue.some(t => t.id === facility.j.id) && facilityQueue.every(t => t.queue === 'facility'));
  assert.equal((await call(`/tickets/${clean.j.id}/status?branch=facility`, ops.token, 'PATCH', { status: 'Sedang Dikerjakan' })).s, 403);
  assert.equal((await call(`/tickets/${clean.j.id}/status?branch=cleaning`, ops.token, 'PATCH', { status: 'Sedang Dikerjakan' })).s, 200);
  console.log('OK operasional branch selection and queue access');
  console.log('\nE2E lolos.'); done(0);
})().catch(e => { console.error('GAGAL:', e.message || e, '\n--- log ---\n' + out); done(1); });
function done(c) {
  const cleanup = () => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); }
    catch (e) { console.error('GAGAL membersihkan data E2E:', e.message); return process.exit(1); }
    process.exit(c);
  };
  if (child.exitCode !== null || child.signalCode !== null) return cleanup();
  child.once('close', cleanup);
  child.kill();
}
