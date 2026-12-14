require('dotenv').config();
const express=require('express'),http=require('http'),crypto=require('crypto');
const {Server}=require('socket.io'),{DatabaseSync}=require('node:sqlite');
const bcrypt=require('bcryptjs'),jwt=require('jsonwebtoken');
const app=express(),server=http.createServer(app),io=new Server(server);
const db=new DatabaseSync('apt.db'),SECRET=process.env.JWT_SECRET||'dev-secret';
const BASE=process.env.BASE_URL||'http://localhost:3000';
const CID=process.env.DOKU_CLIENT_ID,DSEC=process.env.DOKU_SECRET_KEY,DEMO=!(CID&&DSEC);
const NOTIFY_PATH='/api/doku/notify';

db.exec(`
create table if not exists users(id integer primary key,name,email unique,pass,role,active int default 1);
create table if not exists units(id integer primary key,code unique,owner_id int);
create table if not exists contracts(id integer primary key,unit_id int,tenant_id int,status default 'Aktif',start,end_date);
create table if not exists invoices(id integer primary key,no unique,unit_id int,payer_id int,descr,amount int,due,status default 'Belum Dibayar',doku_url,paid_at);
create table if not exists tickets(id integer primary key,unit_id int,creator_id int,category,location,descr,status default 'Menunggu Penanganan',created_at default current_timestamp);
create table if not exists audit(id integer primary key,at default current_timestamp,user,action,detail);`);
if(!db.prepare('select 1 from users').get()){
  const add=db.prepare('insert into users(name,email,pass,role) values(?,?,?,?)'),h=bcrypt.hashSync('password123',8);
  [['Super Admin','superadmin','superadmin'],['Admin Gedung','admin','admin'],['Bu Finance','finance','finance'],
   ['Pak Pemilik','pemilik','pemilik'],['Mba Penyewa','penyewa','penyewa'],['Cleaning 1','cleaning','cleaning'],
   ['Facility 1','facility','facility'],['Petugas Operasional','operasional','operasional'],['Security 1','security','security']]
   .forEach(([n,e,r])=>add.run(n,e+'@apt.test',h,r));
  const id=e=>db.prepare('select id from users where email=?').get(e+'@apt.test').id;
  db.prepare('insert into units(code,owner_id) values(?,?)').run('A-101',id('pemilik'));
  db.prepare("insert into contracts(unit_id,tenant_id,start,end_date) values(1,?,date('now'),date('now','+1 year'))").run(id('penyewa'));
}
if(!db.prepare('select 1 from users where email=?').get('operasional@apt.test')){
  db.prepare('insert into users(name,email,pass,role) values(?,?,?,?)')
    .run('Petugas Operasional','operasional@apt.test',bcrypt.hashSync('password123',8),'operasional');
}
const log=(u,a,d)=>db.prepare('insert into audit(user,action,detail) values(?,?,?)').run(u.email,a,d||'');
const sync=t=>io.emit('refresh',{type:t});
const hasContract=uid=>db.prepare("select * from contracts where tenant_id=? and status='Aktif' and end_date>=date('now')").get(uid);

app.use(express.json({verify:(req,_,buf)=>req.raw=buf}));
app.use(express.static('public'));

const auth=(...roles)=>(req,res,next)=>{try{
  const u=jwt.verify((req.headers.authorization||'').slice(7),SECRET);
  const row=db.prepare('select * from users where id=? and active=1').get(u.id); if(!row)throw 0;
  if(roles.length&&!roles.includes(row.role))return res.status(403).json({error:'Akses ditolak'});
  req.user=row;next();}catch{res.status(401).json({error:'Belum login'})}};

app.get('/api/ping',(q,res)=>res.json({ok:1}));
app.post('/api/login',(req,res)=>{
  let em=String(req.body.email||'').trim().toLowerCase();if(em&&!em.includes('@'))em+='@apt.test';
  const u=db.prepare('select * from users where email=? and active=1').get(em);
  if(!u||!bcrypt.compareSync(req.body.password||'',u.pass))return res.status(401).json({error:'Email/password salah'});
  if(u.role==='penyewa'&&!hasContract(u.id))return res.status(403).json({error:'Kontrak sewa tidak aktif'});
  log(u,'LOGIN');
  res.json({token:jwt.sign({id:u.id},SECRET,{expiresIn:'8h'}),user:{id:u.id,name:u.name,role:u.role}});
});

// ---------- KONTRAK (Admin) ----------
app.post('/api/contracts',auth('admin'),(req,res)=>{
  const{unit_id,tenant_id,start,end_date}=req.body;
  const r=db.prepare('insert into contracts(unit_id,tenant_id,start,end_date) values(?,?,?,?)').run(unit_id,tenant_id,start,end_date);
  log(req.user,'CONTRACT_CREATE','id='+r.lastInsertRowid);sync('contracts');res.json({id:r.lastInsertRowid});
});
app.post('/api/contracts/:id/end',auth('admin'),(req,res)=>{
  db.prepare("update contracts set status='Berakhir' where id=?").run(req.params.id);
  log(req.user,'CONTRACT_END',req.params.id);sync('contracts');res.json({ok:1});
});

// ---------- TAGIHAN + DOKU ----------
app.get('/api/invoices',auth('finance','admin','superadmin','pemilik','penyewa'),(req,res)=>{
  db.prepare("update invoices set status='Jatuh Tempo' where status='Belum Dibayar' and due<date('now')").run();
  const all=['finance','admin','superadmin'].includes(req.user.role);
  res.json(all?db.prepare('select i.*,u.name payer from invoices i join users u on u.id=i.payer_id order by i.id desc').all()
    :db.prepare('select i.*,u.name payer from invoices i join users u on u.id=i.payer_id where payer_id=? order by i.id desc').all(req.user.id));
});
app.post('/api/invoices',auth('finance'),(req,res)=>{
  const{unit_id,payer_id,descr,amount,due}=req.body;
  if(!(amount>0)||!descr||!due)return res.status(400).json({error:'Data tagihan tidak lengkap'});
  const no='INV-'+Date.now();
  db.prepare('insert into invoices(no,unit_id,payer_id,descr,amount,due) values(?,?,?,?,?,?)').run(no,unit_id,payer_id,descr,amount,due);
  log(req.user,'INVOICE_CREATE',no);sync('invoices');res.json({no});
});
function dokuSig(rid,ts,path,body){
  const digest=crypto.createHash('sha256').update(body).digest('base64');
  const c=`Client-Id:${CID}\nRequest-Id:${rid}\nRequest-Timestamp:${ts}\nRequest-Target:${path}\nDigest:${digest}`;
  return 'HMACSHA256='+crypto.createHmac('sha256',DSEC).update(c).digest('base64');
}
async function dokuCheckout(inv,user){
  const path='/checkout/v1/payment';
  const body=JSON.stringify({order:{amount:inv.amount,invoice_number:inv.no,callback_url:BASE+'/?paid='+inv.no},
    payment:{payment_due_date:60},customer:{name:user.name,email:user.email}});
  const rid=crypto.randomUUID(),ts=new Date().toISOString().replace(/\.\d+Z$/,'Z');
  const r=await fetch((process.env.DOKU_BASE||'https://api-sandbox.doku.com')+path,{method:'POST',
    headers:{'Content-Type':'application/json','Client-Id':CID,'Request-Id':rid,'Request-Timestamp':ts,Signature:dokuSig(rid,ts,path,body)},body});
  const j=await r.json(); const url=j.response&&j.response.payment&&j.response.payment.url;
  if(!url)throw new Error('DOKU: '+JSON.stringify(j)); return url;
}
app.post('/api/invoices/:id/pay',auth('pemilik','penyewa'),async(req,res)=>{
  const inv=db.prepare('select * from invoices where id=? and payer_id=?').get(req.params.id,req.user.id);
  if(!inv)return res.status(404).json({error:'Tagihan tidak ditemukan'});
  if(inv.status==='Lunas')return res.status(400).json({error:'Sudah lunas'});
  try{
    const url=DEMO?`${BASE}/mock-pay/${inv.no}`:await dokuCheckout(inv,req.user);
    db.prepare('update invoices set doku_url=? where id=?').run(url,inv.id);
    log(req.user,'PAY_START',inv.no);res.json({url,demo:DEMO});
  }catch(e){res.status(502).json({error:e.message})}
});
function markPaid(no){
  const r=db.prepare("update invoices set status='Lunas',paid_at=datetime('now') where no=? and status!='Lunas'").run(no);
  if(r.changes){log({email:'doku'},'INVOICE_PAID',no);sync('invoices');}
}
app.get('/mock-pay/:no',(req,res)=>{ if(!DEMO)return res.sendStatus(404); markPaid(req.params.no); res.redirect('/?paid='+req.params.no); });
app.post(NOTIFY_PATH,(req,res)=>{ // webhook DOKU
  const h=req.headers,sig=dokuSig(h['request-id'],h['request-timestamp'],NOTIFY_PATH,req.raw||Buffer.from(''));
  if(DEMO||sig!==h['signature'])return res.sendStatus(401);
  const b=req.body; if(b.transaction&&b.transaction.status==='SUCCESS')markPaid(b.order.invoice_number);
  res.sendStatus(200);
});

// ---------- TIKET (auto-routing) ----------
const queueOf=c=>c==='Kebersihan'?'cleaning':'facility';
app.get('/api/tickets',auth(),(req,res)=>{
  const r=req.user.role;
  const branch=String(req.query.branch||'');
  if(r==='operasional'&&!['cleaning','facility'].includes(branch))return res.status(400).json({error:'Pilih cabang operasional'});
  const q=['admin','superadmin'].includes(r)?db.prepare('select * from tickets order by id desc').all()
   :r==='operasional'?db.prepare('select * from tickets where category=? order by id desc').all(branch==='cleaning'?'Kebersihan':'Perbaikan Teknis')
   :['cleaning','facility'].includes(r)?db.prepare('select * from tickets where category=? order by id desc').all(r==='cleaning'?'Kebersihan':'Perbaikan Teknis')
   :db.prepare('select * from tickets where creator_id=? order by id desc').all(req.user.id);
  res.json(q.map(t=>({...t,queue:queueOf(t.category)})));
});
app.post('/api/tickets',auth('pemilik','penyewa'),(req,res)=>{
  const{category,location,descr}=req.body,u=req.user;
  if(!['Kebersihan','Perbaikan Teknis'].includes(category)||!descr)return res.status(400).json({error:'Data tiket tidak valid'});
  let unit;
  if(u.role==='penyewa'){const c=hasContract(u.id);if(!c)return res.status(403).json({error:'Kontrak tidak aktif'});unit=c.unit_id;}
  else{unit=(db.prepare('select id from units where owner_id=?').get(u.id)||{}).id;
    const rented=db.prepare("select 1 from contracts where unit_id=? and status='Aktif'").get(unit);
    if(rented&&location!=='Area Umum')return res.status(403).json({error:'Unit sedang disewakan: hanya laporan Area Umum'});}
  const r=db.prepare('insert into tickets(unit_id,creator_id,category,location,descr) values(?,?,?,?,?)').run(unit,u.id,category,location||'Area Umum',descr);
  log(u,'TICKET_CREATE','#'+r.lastInsertRowid);sync('tickets');res.json({id:r.lastInsertRowid});
});
app.patch('/api/tickets/:id/category',auth('admin'),(req,res)=>{
  db.prepare('update tickets set category=? where id=?').run(req.body.category,req.params.id);
  log(req.user,'TICKET_REROUTE',req.params.id);sync('tickets');res.json({ok:1});
});
const FLOW={'Menunggu Penanganan':'Sedang Dikerjakan','Sedang Dikerjakan':'Selesai'};
app.patch('/api/tickets/:id/status',auth('cleaning','facility','operasional'),(req,res)=>{
  const branch=req.user.role==='operasional'?String(req.query.branch||''):req.user.role;
  if(req.user.role==='operasional'&&!['cleaning','facility'].includes(branch))return res.status(400).json({error:'Pilih cabang operasional'});
  const t=db.prepare('select * from tickets where id=?').get(req.params.id);
  if(!t||queueOf(t.category)!==branch)return res.status(403).json({error:'Bukan antrean cabang yang dipilih'});
  if(FLOW[t.status]!==req.body.status)return res.status(400).json({error:'Transisi status tidak sah'});
  db.prepare('update tickets set status=? where id=?').run(req.body.status,t.id);
  log(req.user,'TICKET_STATUS',`#${t.id} ${req.body.status}`);sync('tickets');res.json({ok:1});
});

app.get('/api/audit',auth('superadmin'),(req,res)=>res.json(db.prepare('select * from audit order by id desc limit 100').all()));
app.get('/api/users',auth('finance','admin','superadmin'),(req,res)=>res.json(db.prepare("select id,name,role from users where role in ('pemilik','penyewa')").all()));

require('./more')({app,db,auth,log,sync,hasContract});
io.use((s,next)=>{try{jwt.verify(s.handshake.auth.token,SECRET);next()}catch{next(new Error('unauthorized'))}});
server.listen(process.env.PORT||3000,()=>console.log(`http://localhost:${process.env.PORT||3000} | DOKU: ${DEMO?'MODE DEMO':'AKTIF'}`));
