# Solvéra Apartment + Mock DOKU

Aplikasi smart-apartment lengkap dengan DOKU palsu (lokal), jalan dengan satu perintah.

## Jalankan
```
npm install
npm start
```
Butuh Node 22.5+ (memakai `node:sqlite`). Lalu buka:

| URL | Isi |
|---|---|
| http://localhost:3000 | Aplikasi penuh (`public/index.html`) + backend + realtime |
| http://localhost:3000/prototype.html | Prototype mandiri (`index_1.html`), tanpa backend, DOKU simulasi bawaan |
| http://localhost:4000 | Mock DOKU (halaman bayar & endpoint API) |
| http://localhost:4000/_debug/transactions | Semua transaksi mock (JSON) |

`prototype.html` juga bisa dibuka langsung dengan klik dua kali, tanpa server.

Di halaman login, tombol demo **Operasional** mengisi akun `operasional@apt.test` (password `password123`). Setelah masuk, pilih cabang **Cleaning** atau **Facility** pada halaman Operasional; daftar tiket dan aksi status mengikuti cabang yang dipilih.

## Coba alur bayar
1. Login sebagai `finance` (klik chip, password `password123`), buka **Tagihan**, terbitkan tagihan untuk `penyewa`.
2. Logout, login sebagai `penyewa`, klik **Bayar via DOKU**.
3. Halaman DOKU mock (tema Solvéra) terbuka. Pilih metode dan klik **Lanjutkan**. QRIS menampilkan QR acak demo, VA menampilkan nomor serta instruksi, dan kartu menampilkan formulir dummy yang tidak mengirim atau menyimpan data.
4. Mock mengirim webhook bertanda tangan ke `/api/doku/notify`, aplikasi menandai **Lunas**, lalu kamu kembali ke aplikasi dengan banner hasil pembayaran.
5. Login sebagai `finance` atau `pemilik`, lihat **Laporan Dana** ikut berubah.

Tombol "Simulasi gagal" / "Simulasi kedaluwarsa" mengirim webhook FAILED / EXPIRED (invoice tetap belum lunas).

## Cara kerja
- `start.js` menjalankan mock lalu `server.js`, dan otomatis mengisi `DOKU_CLIENT_ID`, `DOKU_SECRET_KEY`, `DOKU_BASE` ke mock. Aplikasi keluar dari MODE DEMO dan memakai alur DOKU yang sama dengan sandbox asli.
- Mock memvalidasi signature request (HMACSHA256 + Digest) dan menandatangani webhook dengan rumus yang sama dengan `dokuSig()` di `server.js`.
- Akun Operasional bisa memilih cabang Cleaning atau Facility setelah login. API menampilkan antrean dan mengizinkan perubahan status hanya pada cabang yang dipilih.

## Endpoint mock
`POST /checkout/v1/payment`, `GET /orders/v1/status/:invoice`, `GET|POST /pay/:token`,
`GET /_debug/transactions`, `POST /_debug/reset`, `POST /_debug/renotify/:invoice`.

## Pindah ke DOKU sandbox asli
Di `.env`: `USE_REAL_DOKU=true`, isi `DOKU_CLIENT_ID`, `DOKU_SECRET_KEY`, `DOKU_BASE`. Mock tidak akan dijalankan.

## Akses dari HP / perangkat lain
Set `BASE_URL` dan `MOCK_PUBLIC_URL` ke IP laptop (mis. `http://192.168.1.10:3000` dan `:4000`).

## Tes
`npm test`: tes unit mock + E2E (jalankan app dan mock sungguhan, bayar, cek Lunas).
