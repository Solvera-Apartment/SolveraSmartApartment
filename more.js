// Modul tambahan: pengguna, unit, keamanan, pengumuman, reservasi, laporan dana
const bcrypt=require('bcryptjs');
module.exports=({app,db,auth,log,sync,hasContract})=>{
db.exec(`
create table if not exists guests(id integer primary key,unit_id int,creator_id int,kind,name,plan_date,status default 'Terdaftar');
create table if not exists vehicles(id integer primary key,unit_id int,creator_id int,plate,vtype);
create table if not exists violations(id integer primary key,plate,note,by_user,at default current_timestamp);
create table if not exists incidents(id integer primary key,creator_id int,kind,descr,status default 'Dilaporkan',at default current_timestamp);
create table if not exists announcements(id integer primary key,title,body,kind,facility,on_date,at default current_timestamp);
create table if not exists facilities(id integer primary key,name unique,fee int default 0);
create table if not exists reservations(id integer primary key,user_id int,facility,day,t1,t2,status default 'Menunggu',reason,at default current_timestamp);
create table if not exists reports(id integer primary key,title,paid int,pending int,overdue int,at default current_timestamp);`);
if(!db.prepare('select 1 from facilities').get()){const f=db.prepare('insert into facilities(name,fee) values(?,?)');
  [['Kolam Renang',0],['Gym',0],['Ruang Serbaguna',150000]].forEach(x=>f.run(...x));}
const OP=['pemilik','penyewa'],bad=(res,m,c=400)=>res.status(c).json({error:m});
// unit yang boleh dioperasikan: Penyewa (kontrak aktif) / Pemilik (hanya jika menghuni sendiri)
const unitFor=u=>{ if(u.role==='penyewa'){const c=hasContract(u.id);return c&&c.unit_id}
  const un=db.prepare('select id from units where owner_id=?').get(u.id); if(!un)return null;
  return db.prepare("select 1 from contracts where unit_id=? and status='Aktif'").get(un.id)?null:un.id};
const need=(req,res)=>{const x=unitFor(req.user);if(!x)bad(res,'Akses operasional unit tidak aktif (unit disewakan / kontrak tidak aktif)',403);return x};
const flow=(path,table,map,roles,ev)=>app.patch(path,auth(...roles),(req,res)=>{
  const r=db.prepare(`select * from ${table} where id=?`).get(req.params.id);
  if(!r||!(map[r.status]||[]).includes(req.body.status))return bad(res,'Transisi status tidak sah');
  db.prepare(`update ${table} set status=? where id=?`).run(req.body.status,r.id);
  log(req.user,ev,`#${r.id} ${req.body.status}`);sync(table);res.json({ok:1});});

// ----- Pengguna, unit, master (Super Admin / Admin) -----
app.get('/api/admin/users',auth('superadmin','admin'),(q,res)=>res.json(db.prepare('select id,name,email,role,active from users order by id').all()));
app.post('/api/admin/users',auth('superadmin'),(req,res)=>{const{name,email,password,role}=req.body;
  if(!name||!email||!(password||'').length>=6&&false||!['superadmin','admin','pemilik','penyewa','operasional','security','finance'].includes(role)||(password||'').length<6)return bad(res,'Data tidak valid (password min 6)');
  try{db.prepare('insert into users(name,email,pass,role) values(?,?,?,?)').run(name,String(email).trim().toLowerCase(),bcrypt.hashSync(password,8),role)}catch{return bad(res,'Email sudah dipakai')}
  log(req.user,'USER_CREATE',email);sync('users');res.json({ok:1})});
app.patch('/api/admin/users/:id/active',auth('superadmin'),(req,res)=>{
  db.prepare('update users set active=1-active where id=? and id!=?').run(req.params.id,req.user.id);log(req.user,'USER_TOGGLE',req.params.id);sync('users');res.json({ok:1})});
app.get('/api/units',auth('admin','superadmin','finance'),(q,res)=>res.json(db.prepare(`select u.*,o.name owner,(select t.name from contracts c join users t on t.id=c.tenant_id where c.unit_id=u.id and c.status='Aktif') tenant from units u left join users o on o.id=u.owner_id`).all()));
app.post('/api/units',auth('admin'),(req,res)=>{try{db.prepare('insert into units(code,owner_id) values(?,?)').run(req.body.code,req.body.owner_id)}catch{return bad(res,'Kode unit sudah ada / tidak valid')}
  log(req.user,'UNIT_CREATE',req.body.code);sync('units');res.json({ok:1})});
app.get('/api/contracts',auth('admin'),(q,res)=>res.json(db.prepare('select c.*,u.code unit,t.name tenant from contracts c join units u on u.id=c.unit_id join users t on t.id=c.tenant_id order by c.id desc').all()));
app.get('/api/facilities',auth(),(q,res)=>res.json(db.prepare('select * from facilities').all()));
app.post('/api/facilities',auth('superadmin'),(req,res)=>{try{db.prepare('insert into facilities(name,fee) values(?,?)').run(req.body.name,+req.body.fee||0)}catch{return bad(res,'Nama fasilitas tidak valid')}
  log(req.user,'FACILITY_CREATE',req.body.name);sync('facilities');res.json({ok:1})});

// ----- Keamanan: tamu/kurir, kendaraan, pelanggaran, insiden -----
app.get('/api/guests',auth('security','admin',...OP),(req,res)=>{const own=OP.includes(req.user.role);
  res.json(db.prepare(`select g.*,u.code unit from guests g left join units u on u.id=g.unit_id ${own?'where g.creator_id=?':''} order by g.id desc`).all(...(own?[req.user.id]:[])))});
app.post('/api/guests',auth(...OP),(req,res)=>{const un=need(req,res);if(!un)return;const{kind,name,plan_date}=req.body;
  if(!['Tamu','Kurir','Pindahan Barang'].includes(kind)||!name)return bad(res,'Data tidak lengkap');
  db.prepare('insert into guests(unit_id,creator_id,kind,name,plan_date) values(?,?,?,?,?)').run(un,req.user.id,kind,name,plan_date||null);
  log(req.user,'GUEST_REG',name);sync('guests');res.json({ok:1})});
flow('/api/guests/:id/status','guests',{Terdaftar:['Masuk'],Masuk:['Keluar']},['security'],'GUEST_STATUS');

app.get('/api/vehicles',auth('security','admin',...OP),(req,res)=>{const own=OP.includes(req.user.role);
  res.json(db.prepare(`select v.*,u.code unit from vehicles v left join units u on u.id=v.unit_id ${own?'where v.creator_id=?':''} order by v.id desc`).all(...(own?[req.user.id]:[])))});
app.post('/api/vehicles',auth(...OP),(req,res)=>{const un=need(req,res);if(!un)return;if(!req.body.plate)return bad(res,'Plat wajib diisi');
  db.prepare('insert into vehicles(unit_id,creator_id,plate,vtype) values(?,?,?,?)').run(un,req.user.id,req.body.plate.toUpperCase(),req.body.vtype||'Mobil');
  log(req.user,'VEHICLE_REG',req.body.plate);sync('vehicles');res.json({ok:1})});
app.get('/api/violations',auth('security','admin'),(q,res)=>res.json(db.prepare('select * from violations order by id desc').all()));
app.post('/api/violations',auth('security'),(req,res)=>{if(!req.body.plate||!req.body.note)return bad(res,'Plat & catatan wajib');
  db.prepare('insert into violations(plate,note,by_user) values(?,?,?)').run(req.body.plate.toUpperCase(),req.body.note,req.user.email);
  log(req.user,'VIOLATION',req.body.plate);sync('violations');res.json({ok:1})});

app.get('/api/incidents',auth('security','admin',...OP),(req,res)=>{const own=OP.includes(req.user.role);
  res.json(db.prepare(`select i.*,u.name reporter from incidents i join users u on u.id=i.creator_id ${own?'where i.creator_id=?':''} order by i.id desc`).all(...(own?[req.user.id]:[])))});
app.post('/api/incidents',auth('security',...OP),(req,res)=>{const{kind,descr}=req.body;
  if(!['Insiden Keamanan','Barang Hilang','Barang Temuan'].includes(kind)||!descr)return bad(res,'Data tidak lengkap');
  db.prepare('insert into incidents(creator_id,kind,descr) values(?,?,?)').run(req.user.id,kind,descr);log(req.user,'INCIDENT_CREATE',kind);sync('incidents');res.json({ok:1})});
flow('/api/incidents/:id/status','incidents',{Dilaporkan:['Dalam Penanganan'],'Dalam Penanganan':['Selesai','Ditutup'],Selesai:['Ditutup']},['security'],'INCIDENT_STATUS');

// ----- Pengumuman -----
app.get('/api/announcements',auth(),(q,res)=>res.json(db.prepare('select * from announcements order by id desc').all()));
app.post('/api/announcements',auth('admin'),(req,res)=>{const{title,body,kind,facility,on_date}=req.body;if(!title||!body)return bad(res,'Judul & isi wajib');
  db.prepare('insert into announcements(title,body,kind,facility,on_date) values(?,?,?,?,?)').run(title,body,kind||'Pengumuman',facility||null,on_date||null);
  log(req.user,'ANN_CREATE',title);sync('announcements');res.json({ok:1})});
app.delete('/api/announcements/:id',auth('admin'),(req,res)=>{db.prepare('delete from announcements where id=?').run(req.params.id);log(req.user,'ANN_DELETE',req.params.id);sync('announcements');res.json({ok:1})});

// ----- Reservasi fasilitas (cek bentrok) -----
const clash=(f,day,t1,t2)=>db.prepare("select 1 from reservations where facility=? and day=? and status='Disetujui' and t1<? and t2>?").get(f,day,t2,t1)
  ||db.prepare("select 1 from announcements where kind='Perawatan' and facility=? and on_date=?").get(f,day);
app.get('/api/reservations',auth('admin','security',...OP),(req,res)=>{const r=req.user.role;
  res.json(db.prepare(`select r.*,u.name who from reservations r join users u on u.id=r.user_id ${OP.includes(r)?'where r.user_id=?':r==='security'?"where r.status='Disetujui'":''} order by r.day desc,r.id desc`).all(...(OP.includes(r)?[req.user.id]:[])))});
app.post('/api/reservations',auth(...OP),(req,res)=>{if(!need(req,res))return;const{facility,day,t1,t2}=req.body;
  if(!facility||!day||!t1||!t2||t1>=t2)return bad(res,'Tanggal/jam tidak valid');
  if(clash(facility,day,t1,t2))return bad(res,'Jadwal bentrok dengan reservasi lain / jadwal perawatan',409);
  db.prepare('insert into reservations(user_id,facility,day,t1,t2) values(?,?,?,?,?)').run(req.user.id,facility,day,t1,t2);
  log(req.user,'RESV_CREATE',facility+' '+day);sync('reservations');res.json({ok:1})});
app.patch('/api/reservations/:id',auth('admin'),(req,res)=>{
  const r=db.prepare('select * from reservations where id=?').get(req.params.id),{status,reason}=req.body;
  if(!r||r.status!=='Menunggu'||!['Disetujui','Ditolak'].includes(status))return bad(res,'Transisi status tidak sah');
  if(status==='Ditolak'&&!reason)return bad(res,'Alasan penolakan wajib diisi');
  if(status==='Disetujui'&&clash(r.facility,r.day,r.t1,r.t2))return bad(res,'Bentrok jadwal',409);
  db.prepare('update reservations set status=?,reason=? where id=?').run(status,reason||null,r.id);
  if(status==='Disetujui'){const f=db.prepare('select fee from facilities where name=?').get(r.facility);
    if(f&&f.fee>0){const u=db.prepare('select * from users where id=?').get(r.user_id);
      db.prepare('insert into invoices(no,unit_id,payer_id,descr,amount,due) values(?,?,?,?,?,?)').run('INV-'+Date.now(),unitFor(u)||null,u.id,`Reservasi ${r.facility} ${r.day}`,f.fee,r.day);sync('invoices');}}
  log(req.user,'RESV_'+status.toUpperCase(),'#'+r.id);sync('reservations');res.json({ok:1})});

// ----- Laporan transparansi dana -----
const stat=()=>{const s=x=>db.prepare('select coalesce(sum(amount),0) v from invoices where status=?').get(x).v;return{paid:s('Lunas'),pending:s('Belum Dibayar'),overdue:s('Jatuh Tempo')}};
app.get('/api/reports',auth('finance','admin','superadmin','pemilik'),(req,res)=>res.json({
  live:req.user.role==='pemilik'?null:stat(),published:db.prepare('select * from reports order by id desc').all()}));
app.post('/api/reports',auth('finance'),(req,res)=>{const s=stat();if(!req.body.title)return bad(res,'Judul wajib');
  db.prepare('insert into reports(title,paid,pending,overdue) values(?,?,?,?)').run(req.body.title,s.paid,s.pending,s.overdue);
  log(req.user,'REPORT_PUBLISH',req.body.title);sync('reports');res.json({ok:1})});
app.post('/api/password',auth(),(req,res)=>{const{old,neu}=req.body;
  if(!bcrypt.compareSync(old||'',req.user.pass))return bad(res,'Password lama salah');
  if(!neu||neu.length<6)return bad(res,'Password baru minimal 6 karakter');
  db.prepare('update users set pass=? where id=?').run(bcrypt.hashSync(neu,8),req.user.id);log(req.user,'PASSWORD_CHANGE');res.json({ok:1})});
};
