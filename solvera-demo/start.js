// Satu perintah: jalankan Mock DOKU (port 4000) + aplikasi (port 3000), sudah saling terhubung.
require('dotenv').config();
const env = process.env;
const REAL = env.USE_REAL_DOKU === 'true';

env.PORT ||= '3000';
env.BASE_URL ||= `http://localhost:${env.PORT}`;
env.MOCK_PORT ||= '4000';

if (!REAL) {
  env.DOKU_CLIENT_ID ||= 'MCH-SOLVERA-DEMO';
  env.DOKU_SECRET_KEY ||= 'SK-solvera-demo-secret';
  env.DOKU_BASE = `http://localhost:${env.MOCK_PORT}`;        // arahkan app ke mock
  env.NOTIFY_URL ||= `http://localhost:${env.PORT}/api/doku/notify`;
  const { app } = require('./mock-doku/server');
  app.listen(env.MOCK_PORT, () => console.log(`Mock DOKU  -> http://localhost:${env.MOCK_PORT}`));
}
require('./server'); // aplikasi utama (tidak diubah)
console.log(`Prototype mandiri -> http://localhost:${env.PORT}/prototype.html`);
