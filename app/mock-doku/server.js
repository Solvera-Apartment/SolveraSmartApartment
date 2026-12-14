// Mock DOKU Checkout API (JS + JSON file). Format mengikuti DOKU Checkout v1.
require('dotenv').config();
const express = require('express'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const QRCode = require('qrcode');

const PORT = process.env.MOCK_PORT || 4000;
const PUBLIC = process.env.MOCK_PUBLIC_URL || `http://localhost:${PORT}`;
const MERCHANT = process.env.MERCHANT_NAME || 'Solvéra Apartment';
const CID = process.env.DOKU_CLIENT_ID || 'MCH-TEST-0001';
const DSEC = process.env.DOKU_SECRET_KEY || 'SK-test-secret-key';
const NOTIFY_URL = process.env.NOTIFY_URL || 'http://localhost:3000/api/doku/notify';
const SKIP_SIG = process.env.SKIP_SIGNATURE === 'true';

// ---------- Penyimpanan JSON ----------
const DB_FILE = path.join(__dirname, 'data', 'transactions.json');
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
let tx = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : {};
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(tx, null, 2));

// ---------- Util ----------
const nowIso = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const fmtDoku = d => d.toISOString().replace(/[-:T]/g, '').slice(0, 14); // yyyyMMddHHmmss
const rid = () => crypto.randomUUID();

// Signature DOKU: HMACSHA256 atas Client-Id, Request-Id, Request-Timestamp, Request-Target, [Digest]
function sign(clientId, requestId, ts, target, body) {
  let c = `Client-Id:${clientId}\nRequest-Id:${requestId}\nRequest-Timestamp:${ts}\nRequest-Target:${target}`;
  if (body && body.length) c += `\nDigest:${crypto.createHash('sha256').update(body).digest('base64')}`;
  return 'HMACSHA256=' + crypto.createHmac('sha256', DSEC).update(c).digest('base64');
}
const err = (res, code, msg, type = 'invalid_request') =>
  res.status(code).json({ message: [msg], error: { code, type, message: msg } });

// Middleware: validasi header + signature
function verify(req, res, next) {
  const h = req.headers;
  if (!h['client-id'] || !h['request-id'] || !h['request-timestamp'] || !h.signature)
    return err(res, 400, 'Missing required header (Client-Id, Request-Id, Request-Timestamp, Signature)');
  if (h['client-id'] !== CID) return err(res, 401, 'Invalid Client-Id', 'unauthorized');
  if (!SKIP_SIG) {
    const expected = sign(h['client-id'], h['request-id'], h['request-timestamp'], req.path, req.raw);
    if (expected !== h.signature) return err(res, 401, 'Invalid signature', 'unauthorized');
  }
  next();
}
const respond = (req, res, payload) => {
  const rId = req.headers['request-id'], ts = nowIso();
  const body = JSON.stringify(payload);
  res.set({ 'Client-Id': CID, 'Request-Id': rId, 'Response-Timestamp': ts,
    Signature: sign(CID, rId, ts, req.path, body), 'Content-Type': 'application/json' });
  res.send(body);
};

// ---------- Webhook ke aplikasi utama ----------
async function sendNotify(t) {
  const body = JSON.stringify({
    service: { id: t.method.service },
    acquirer: { id: t.method.acquirer },
    channel: { id: t.method.channel },
    transaction: { status: t.status, date: t.paid_at || nowIso(), original_request_id: t.request_id },
    order: { invoice_number: t.invoice_number, amount: t.amount },
    ...(t.method.service === 'VIRTUAL_ACCOUNT' && { virtual_account_info: { virtual_account_number: t.va } })
  });
  const target = new URL(NOTIFY_URL).pathname, id = rid(), ts = nowIso();
  try {
    const r = await fetch(NOTIFY_URL, { method: 'POST', body, headers: {
      'Content-Type': 'application/json', 'Client-Id': CID, 'Request-Id': id,
      'Request-Timestamp': ts, Signature: sign(CID, id, ts, target, body) } });
    t.notify = { at: nowIso(), http_status: r.status };
    console.log(`[notify] ${t.invoice_number} ${t.status} -> ${NOTIFY_URL} (${r.status})`);
  } catch (e) {
    t.notify = { at: nowIso(), error: e.message };
    console.log(`[notify] GAGAL ${t.invoice_number}: ${e.message}`);
  }
  save();
}

// Tandai kedaluwarsa jika lewat batas waktu
const refresh = t => { if (t.status === 'PENDING' && Date.now() > new Date(t.expired_at).getTime()) { t.status = 'EXPIRED'; save(); } return t; };

// ---------- App ----------
const app = express();
app.use(express.json({ verify: (req, _, buf) => (req.raw = buf) }));
app.use(express.urlencoded({ extended: false }));

// 1) Buat checkout: POST /checkout/v1/payment
app.post('/checkout/v1/payment', verify, (req, res) => {
  const { order, payment, customer } = req.body || {};
  if (!order || !(order.amount > 0) || !order.invoice_number)
    return err(res, 400, 'order.amount dan order.invoice_number wajib diisi');
  const existing = tx[order.invoice_number];
  if (existing && refresh(existing).status === 'SUCCESS')
    return err(res, 409, 'Invoice number sudah dibayar', 'conflict');

  const token = crypto.randomBytes(16).toString('hex');
  const minutes = (payment && +payment.payment_due_date) || 60;
  const expires = new Date(Date.now() + minutes * 60000);
  const t = {
    invoice_number: order.invoice_number, amount: order.amount, currency: 'IDR',
    callback_url: order.callback_url || null, customer: customer || {},
    request_id: req.headers['request-id'], token, status: 'PENDING',
    created_at: nowIso(), expired_at: expires.toISOString(), method: {}, paid_at: null
  };
  tx[t.invoice_number] = t; save();

  respond(req, res, {
    message: ['SUCCESS'],
    response: {
      order: { amount: order.amount, invoice_number: order.invoice_number, currency: 'IDR',
        session_id: 'mock-' + token.slice(0, 16), callback_url: order.callback_url || '', line_items: order.line_items || [] },
      payment: { payment_method_types: ['VIRTUAL_ACCOUNT_BCA', 'VIRTUAL_ACCOUNT_BANK_MANDIRI', 'QRIS', 'CREDIT_CARD'],
        payment_due_date: minutes, token_id: token, url: `${PUBLIC}/pay/${token}`, expired_date: fmtDoku(expires) },
      customer: customer || {},
      additional_info: { origin: { product: 'MOCK-CHECKOUT', system: 'mock-doku', apiFormat: 'JOKUL' } },
      uuid: rid().replace(/-/g, '').slice(0, 20),
      headers: { request_id: req.headers['request-id'], signature: req.headers.signature, date: req.headers['request-timestamp'], client_id: CID }
    }
  });
});

// 2) Cek status: GET /orders/v1/status/:invoice
app.get('/orders/v1/status/:inv', verify, (req, res) => {
  const t = tx[req.params.inv];
  if (!t) return err(res, 404, 'Order tidak ditemukan', 'not_found');
  refresh(t);
  respond(req, res, {
    order: { invoice_number: t.invoice_number, amount: t.amount },
    transaction: { status: t.status, date: t.paid_at || t.created_at, original_request_id: t.request_id },
    acquirer: { id: t.method.acquirer || null }, channel: { id: t.method.channel || null }
  });
});

// ---------- Halaman bayar (hosted payment page) ----------
const METHODS = {
  bca:     { label: 'VA BCA',     service: 'VIRTUAL_ACCOUNT', acquirer: 'BANK_BCA',     channel: 'VIRTUAL_ACCOUNT_BCA' },
  mandiri: { label: 'VA Mandiri', service: 'VIRTUAL_ACCOUNT', acquirer: 'BANK_MANDIRI', channel: 'VIRTUAL_ACCOUNT_BANK_MANDIRI' },
  qris:    { label: 'QRIS',       service: 'EMONEY',          acquirer: 'QRIS',         channel: 'QRIS' },
  card:    { label: 'Kartu Kredit/Debit', service: 'CREDIT_CARD', acquirer: 'CARD', channel: 'CREDIT_CARD' }
};
const rp = n => 'Rp ' + Number(n).toLocaleString('id-ID');
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const page = body => `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>DOKU Checkout (Mock) - ${esc(MERCHANT)}</title>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root{color-scheme:dark;--bg:#4a0f1e;--bg2:#2a0610;--line:rgba(201,163,95,.3);--gold:#c9a35f;--gold2:#a98746;--cream:#f3e9dc;--mut:#b9a79a;--serif:'Cormorant Garamond',Georgia,serif}
*{box-sizing:border-box}
body{font:14px/1.5 'Inter',system-ui,sans-serif;margin:0;color:var(--cream);min-height:100vh;display:grid;place-items:center;padding:20px;
background:radial-gradient(1100px 600px at 75% 0,#701b2d 0,var(--bg) 50%,var(--bg2) 100%) fixed}
.c{width:min(420px,100%);background:rgba(255,255,255,.06);border:1px solid var(--line);border-radius:4px;padding:26px;backdrop-filter:blur(4px)}
.brand{font:600 22px var(--serif);letter-spacing:.14em}.sub{font-size:10px;letter-spacing:.45em;opacity:.85}
.tag{display:inline-block;margin:14px 0 4px;padding:2px 10px;border-radius:99px;font-size:11px;background:rgba(201,163,95,.18);color:var(--gold)}
.mut{color:var(--mut);font-size:13px}.inv{font:500 22px var(--serif);margin:6px 0 0}
.amt{font:600 34px var(--serif);color:var(--gold);margin:6px 0 14px}
.sec{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--gold);margin:18px 0 8px}
label.m{display:flex;align-items:center;gap:10px;padding:11px 12px;margin-bottom:8px;border:1px solid var(--line);border-radius:2px;cursor:pointer;background:rgba(0,0,0,.2)}
label.m:has(input:checked){border-color:var(--gold);background:rgba(201,163,95,.14)}input[type=radio]{accent-color:var(--gold)}
button{width:100%;padding:12px;border-radius:2px;font:inherit;cursor:pointer;letter-spacing:.06em;transition:.2s}
.go{background:var(--gold2);border:1px solid var(--gold2);color:#fff;margin-top:10px;font-weight:600}.go:hover{background:var(--gold);color:#2a0610}
.sim{display:flex;gap:8px;margin-top:14px}.sim button{background:transparent;border:1px solid var(--line);color:var(--mut);font-size:12px;padding:8px}
.sim button:hover{border-color:var(--gold);color:var(--cream)}
.qr{display:block;width:220px;height:220px;max-width:100%;margin:12px auto;background:#fff;padding:10px;border-radius:4px}
.va{padding:14px;background:rgba(0,0,0,.22);border:1px solid var(--line);font:600 22px ui-monospace,monospace;text-align:center;letter-spacing:.08em;overflow-wrap:anywhere}
.steps{padding-left:20px;color:var(--cream)}.steps li{padding:3px 0}
.notice{padding:10px;border:1px solid var(--line);color:var(--mut);font-size:12px;margin:12px 0}
.fields{display:grid;gap:10px}.fields label{display:grid;gap:4px;color:var(--mut);font-size:12px}
.fields input{width:100%;padding:10px;border:1px solid var(--line);border-radius:2px;background:rgba(0,0,0,.25);color:var(--cream);font:inherit}
.fields input:focus{outline:1px solid var(--gold)}
.back-method{display:block;margin-top:12px;text-align:center;color:var(--mut)}
.st{display:inline-block;padding:3px 12px;border-radius:99px;font-size:12px}.SUCCESS{background:rgba(90,170,120,.2);color:#9fe0b4}.FAILED,.EXPIRED{background:rgba(230,90,90,.2);color:#ffb3b3}
a.back{display:block;text-align:center;margin-top:16px;padding:12px;border:1px solid var(--gold);color:var(--cream);text-decoration:none;border-radius:2px}
a.back:hover{background:var(--gold);color:#2a0610}
.foot{margin-top:16px;font-size:11px;color:var(--mut);text-align:center}
</style></head><body><div class="c"><div class="brand">${esc(MERCHANT.toUpperCase())}</div><div class="sub">PAYMENT &middot; DOKU CHECKOUT</div>${body}
<div class="foot">Halaman simulasi. Tidak ada uang sungguhan yang diproses.</div></div></body></html>`;

app.get('/pay/:token', async (req, res, next) => {
  const t = Object.values(tx).find(x => x.token === req.params.token);
  if (!t) return res.status(404).send(page('<h1 class="inv">Link pembayaran tidak ditemukan</h1>'));
  refresh(t);
  if (t.status !== 'PENDING') return res.send(page(`<span class="tag">MOCK</span><h2 class="inv">${esc(t.invoice_number)}</h2>
    <p><span class="st ${t.status}">${t.status}</span></p><div class="amt">${rp(t.amount)}</div>
    ${t.callback_url ? `<a class="back" href="${esc(t.callback_url)}">Kembali ke aplikasi</a>` : ''}`));
  const exp = new Date(t.expired_at).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
  const selected = req.query.choose ? null : (req.query.method || t.method_key);
  if (selected && selected === t.method_key) {
    const method = METHODS[selected];
    if (selected === 'qris') {
      let qr;
      try { qr = await QRCode.toDataURL(t.qr_payload, { errorCorrectionLevel: 'M', margin: 1, width: 220 }); }
      catch (error) { return next(error); }
      return res.send(page(`<span class="tag">MOCK - SANDBOX</span><h2 class="inv">${esc(t.invoice_number)}</h2>
        <div class="mut">Bayar sebelum ${esc(exp)}</div><div class="amt">${rp(t.amount)}</div>
        <div class="sec">Pindai QRIS simulasi</div><img class="qr" src="${qr}" alt="QR pembayaran simulasi">
        <p class="mut">Buka aplikasi bank/e-wallet, pilih menu Scan/QRIS, pindai kode, lalu periksa nominal sebelum konfirmasi.</p>
        <div class="notice">QR acak untuk demo lokal. Tidak terhubung ke pembayaran sungguhan.</div>
        <form method="post" action="/pay/${t.token}"><input type="hidden" name="method" value="qris">
          <button class="go" name="action" value="success">Saya sudah membayar (simulasi)</button>
        </form><a class="back-method" href="/pay/${t.token}?choose=1">Ganti metode pembayaran</a>`));
    }
    if (method.service === 'VIRTUAL_ACCOUNT') {
      const bank = selected === 'bca' ? 'BCA' : 'Mandiri';
      const steps = selected === 'bca'
        ? ['Buka BCA mobile dan pilih m-Transfer.', 'Pilih BCA Virtual Account, lalu masukkan nomor VA.', 'Pastikan nama dan nominal sesuai, lalu konfirmasi dengan PIN.']
        : ['Buka Livin’ by Mandiri dan pilih menu Bayar/Virtual Account.', 'Masukkan nomor VA dan lanjutkan.', 'Periksa nama dan nominal, lalu konfirmasi dengan PIN.'];
      return res.send(page(`<span class="tag">MOCK - SANDBOX</span><h2 class="inv">${esc(t.invoice_number)}</h2>
        <div class="mut">VA ${bank} · Bayar sebelum ${esc(exp)}</div><div class="amt">${rp(t.amount)}</div>
        <div class="sec">Nomor virtual account</div><div class="va">${esc(t.virtual_accounts[selected])}</div>
        <div class="sec">Cara membayar</div><ol class="steps">${steps.map(step => `<li>${step}</li>`).join('')}</ol>
        <div class="notice">Nomor VA dan instruksi ini hanya simulasi, bukan rekening pembayaran sungguhan.</div>
        <form method="post" action="/pay/${t.token}"><input type="hidden" name="method" value="${selected}">
          <button class="go" name="action" value="success">Saya sudah membayar (simulasi)</button>
        </form><a class="back-method" href="/pay/${t.token}?choose=1">Ganti metode pembayaran</a>`));
    }
    if (selected === 'card') {
      return res.send(page(`<span class="tag">MOCK - SANDBOX</span><h2 class="inv">${esc(t.invoice_number)}</h2>
        <div class="mut">Kartu Kredit/Debit · Bayar sebelum ${esc(exp)}</div><div class="amt">${rp(t.amount)}</div>
        <div class="sec">Informasi kartu</div><div class="notice">Gunakan data dummy saja. Data kartu di bawah tidak dikirim atau disimpan.</div>
        <form method="post" action="/pay/${t.token}" autocomplete="off">
          <input type="hidden" name="method" value="card">
          <div class="fields">
            <label>Nama pemegang kartu<input id="card-name" type="text" autocomplete="off" required></label>
            <label>Nomor kartu<input id="card-number" type="text" inputmode="numeric" autocomplete="off" maxlength="23" pattern="[0-9 ]{12,23}" placeholder="4242 4242 4242 4242" required></label>
            <label>Masa berlaku (MM/YY)<input id="card-expiry" type="text" inputmode="numeric" autocomplete="off" maxlength="5" pattern="(0[1-9]|1[0-2])/[0-9]{2}" placeholder="MM/YY" required></label>
            <label>CVV<input id="card-cvv" type="password" inputmode="numeric" autocomplete="off" maxlength="4" pattern="[0-9]{3,4}" required></label>
          </div>
          <button class="go" name="action" value="success">Bayar (simulasi)</button>
        </form><a class="back-method" href="/pay/${t.token}?choose=1">Ganti metode pembayaran</a>`));
    }
  }
  res.send(page(`<span class="tag">MOCK - SANDBOX</span><h2 class="inv">${esc(t.invoice_number)}</h2>
    <div class="mut">${esc(t.customer.name || '')} ${t.customer.email ? '&middot; ' + esc(t.customer.email) : ''}</div>
    <div class="amt">${rp(t.amount)}</div><div class="mut">Bayar sebelum ${esc(exp)}</div>
    <form method="post" action="/pay/${t.token}">
      <div class="sec">Metode pembayaran</div>
      ${Object.entries(METHODS).map(([k, v], i) => `<label class="m"><input type="radio" name="method" value="${k}" ${i ? '' : 'checked'}> ${v.label}</label>`).join('')}
      <button class="go" name="action" value="choose">Lanjutkan</button>
      <div class="sim"><button name="action" value="failed">Simulasi gagal</button><button name="action" value="expired">Simulasi kedaluwarsa</button></div>
    </form>`));
});

app.post('/pay/:token', async (req, res) => {
  const t = Object.values(tx).find(x => x.token === req.params.token);
  if (!t) return res.sendStatus(404);
  refresh(t);
  if (t.status === 'PENDING') {
    const methodKey = String(req.body.method || '');
    const m = METHODS[methodKey];
    if (req.body.action === 'choose') {
      if (!m) return res.status(400).send(page('<h1 class="inv">Metode pembayaran tidak valid</h1>'));
      t.method_key = methodKey;
      t.method = { service: m.service, acquirer: m.acquirer, channel: m.channel };
      if (m.service === 'VIRTUAL_ACCOUNT') {
        t.virtual_accounts = t.virtual_accounts || {};
        t.virtual_accounts[methodKey] = t.virtual_accounts[methodKey] || `${methodKey === 'bca' ? '88' : '89'}${crypto.randomInt(0, 100000000000000).toString().padStart(14, '0')}`;
      }
      if (methodKey === 'qris') t.qr_payload = t.qr_payload || `SOLVERA-DEMO:${t.invoice_number}:${crypto.randomBytes(8).toString('hex')}`;
      save();
      return res.redirect(`/pay/${t.token}?method=${methodKey}`);
    }
    if (!m || !['success', 'failed', 'expired'].includes(req.body.action) ||
        (req.body.action === 'success' && methodKey !== t.method_key))
      return res.status(400).send(page('<h1 class="inv">Pilihan pembayaran tidak valid</h1>'));
    if (req.body.action !== 'success') {
      t.method_key = methodKey;
      t.method = { service: m.service, acquirer: m.acquirer, channel: m.channel };
    }
    t.status = { success: 'SUCCESS', failed: 'FAILED', expired: 'EXPIRED' }[req.body.action] || 'FAILED';
    if (t.status === 'SUCCESS') t.paid_at = nowIso();
    save();
    await sendNotify(t); // webhook dikirim dulu, baru user dialihkan: saat kembali, invoice sudah Lunas
  }
  res.redirect(t.callback_url || `/pay/${t.token}`);
});

// ---------- Utilitas dev ----------
app.get('/', (req, res) => res.send(page(`<h1>Mock DOKU</h1><p class=m>Client-Id: ${CID}<br>Notify: ${NOTIFY_URL}</p>
  <p class=m>${Object.keys(tx).length} transaksi. Lihat <a href="/_debug/transactions">/_debug/transactions</a></p>`)));
app.get('/_debug/transactions', (req, res) => res.json(Object.values(tx).map(refresh)));
app.post('/_debug/reset', (req, res) => { tx = {}; save(); res.json({ ok: 1 }); });
// Kirim ulang webhook secara manual
app.post('/_debug/renotify/:inv', async (req, res) => {
  const t = tx[req.params.inv]; if (!t) return res.sendStatus(404);
  await sendNotify(t); res.json(t.notify);
});

if (require.main === module) app.listen(PORT, () =>
  console.log(`Mock DOKU jalan di ${PUBLIC} | Client-Id: ${CID} | Notify: ${NOTIFY_URL}`));
module.exports = { app, sign };
