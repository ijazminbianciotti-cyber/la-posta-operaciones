import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.DATA_DIR || './data';
mkdirSync(home, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(home, 'posta.sqlite'));
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS invites (token TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, role TEXT, expires INTEGER);
  CREATE TABLE IF NOT EXISTS alerts (id INTEGER PRIMARY KEY, uid TEXT, task TEXT, message TEXT, at TEXT, seen INTEGER DEFAULT 0);
  CREATE INDEX IF NOT EXISTS alerts_by_user ON alerts(uid,id);
  CREATE TABLE IF NOT EXISTS staff_profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS kitchen_orders (
    id TEXT PRIMARY KEY, destination TEXT NOT NULL, items TEXT NOT NULL, notes TEXT NOT NULL,
    created_at TEXT NOT NULL, author TEXT NOT NULL, author_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Nuevo', updated_at TEXT, updated_by TEXT
  );
  CREATE INDEX IF NOT EXISTS kitchen_orders_date ON kitchen_orders(created_at);
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, role TEXT, password TEXT, active INTEGER DEFAULT 1);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, uid TEXT, expires INTEGER);
  CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, task TEXT, mime TEXT, bytes BLOB);
  CREATE TABLE IF NOT EXISTS rooms (number INTEGER PRIMARY KEY, beds TEXT, photo TEXT);
  CREATE TABLE IF NOT EXISTS room_doors (number INTEGER PRIMARY KEY, photo TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS reception (id INTEGER PRIMARY KEY, version INTEGER, body TEXT);
  INSERT OR IGNORE INTO reception VALUES (1,0,'{"version":1,"stays":[],"sales":[],"moves":[],"closures":[],"capacities":{}}');
`);
const roles = ['admin','recepcion','limpieza','mantenimiento','cocina'];
const allowedImages = ['image/jpeg','image/png','image/webp'];
const exec = (sql, ...args) => db.prepare(sql).run(...args);
const one = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const clean = (s, max = 500) => typeof s === 'string' ? s.trim().slice(0,max) : '';
const hash = (password, salt = randomBytes(16).toString('hex')) => salt + ':' + scryptSync(password,salt,32).toString('hex');
const manager = u => ['admin','recepcion'].includes(u.role);
const canInvite=(user,role)=>user.role==='admin'||(user.role==='recepcion'&&['limpieza','mantenimiento','cocina'].includes(role));
const publicUser = ({id,email,name,role,active}) => ({id,email,name,role,active});
const userCols = 'id,email,name,role,active';
const day = () => new Intl.DateTimeFormat('en-CA',{timeZone:'America/Argentina/Buenos_Aires',dateStyle:'short'}).format(new Date());
function createUser(data) {
  const email = clean(data.email,150).toLowerCase();
  const name = clean(data.name,100);
  if (!email.includes('@') || !name || !roles.includes(data.role) || typeof data.password !== 'string' || data.password.length < 12 || data.password.length > 128) fail('Ingresá nombre, correo, rol y una contraseña de 12 a 128 caracteres.');
  if (one('SELECT id FROM users WHERE email=?',email)) fail('Ya existe una cuenta con ese correo.',409);
  const id=randomUUID();
  exec('INSERT INTO users(id,email,name,role,password) VALUES(?,?,?,?,?)',id,email,name,data.role,hash(data.password));
  return {id,email,name,role:data.role,active:1};
}
if (!one('SELECT id FROM users LIMIT 1')) {
  if (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD) throw Error('Definí ADMIN_EMAIL y ADMIN_PASSWORD para crear la primera cuenta.');
  createUser({name:'Administración',email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD,role:'admin'});
}
async function read(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) fail('Se esperaba JSON.',415);
  const chunks=[]; let size=0;
  for await (const chunk of req) {
    size+=chunk.length;
    if (size>6_000_000) fail('El archivo es demasiado grande.',413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { fail('Datos inválidos.'); }
}
const cookie = req => /(?:^|;\s*)posta=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1] || '';
const sessionCookie = (token, age) => 'posta='+token+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+age+(process.env.COOKIE_SECURE==='1'?'; Secure':'');
function openSession(account) {
  const token=randomBytes(32).toString('hex');
  exec('DELETE FROM sessions WHERE expires<=?',Date.now());
  exec('INSERT INTO sessions VALUES(?,?,?)',token,account.id,Date.now()+43_200_000);
  return token;
}
const userFor = req => one('SELECT u.* FROM users u JOIN sessions s ON s.uid=u.id WHERE s.token=? AND s.expires>? AND u.active=1',cookie(req),Date.now());
function repairDeadline(value) {
  if (value===''||value===undefined) return '';
  if (typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)
      ||!validDate(value.slice(0,10))||Number(value.slice(11,13))>23||Number(value.slice(14))>59) fail('Ingresá una fecha y hora límite válidas.');
  return value;
}
const isOverdue=(task,now)=>task.kind==='reparacion'&&!['Hecho','Cancelada'].includes(task.status)&&Boolean(task.deadline)&&Date.parse(task.deadline+'-03:00')<=now;
const loadTask = id => { const row=one('SELECT body FROM tasks WHERE id=?',id); return row && JSON.parse(row.body); };
const canSee = (u,t) => Boolean(t && (manager(u) || t.assignee===u.id || t.creator===u.id || t.mentioned?.includes(u.id)));
const digest = token => createHash('sha256').update(token).digest('hex');
function alert(uid,task,message) {
  if (uid && !uid.startsWith('perfil:')) exec('INSERT INTO alerts(uid,task,message,at) VALUES(?,?,?,?)',uid,task.id,message,new Date().toISOString());
}
function taskName(t) {
  const place=/^\d+$/.test(t.room)?'Habitación '+t.room:t.room;
  return place+(t.kind==='limpieza'?(t.bed?' · Cama '+t.bed:' · Limpieza'):' · Reparación');
}
function photo(data, task) {
  if (!data) return null;
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([a-zA-Z0-9+/=]+)$/.exec(data);
  if (!match || !allowedImages.includes(match[1])) fail('Adjuntá una foto JPG, PNG o WebP.');
  const bytes=Buffer.from(match[2],'base64');
  const valid = match[1]==='image/jpeg' ? bytes[0]===255&&bytes[1]===216 : match[1]==='image/png' ? bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) : bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP';
  if (!valid || bytes.length>3_500_000) fail('La foto es inválida o demasiado grande.');
  const id=randomUUID();
  exec('INSERT INTO photos VALUES(?,?,?,?)',id,task,match[1],bytes);
  return id;
}
function assignee(id, kind) {
  if (!id) return '';
  if (typeof id!=='string') fail('Responsable inválido.');
  const worker=id.startsWith('perfil:')
    ? one('SELECT role FROM staff_profiles WHERE id=? AND active=1',id)
    : one('SELECT role FROM users WHERE id=? AND active=1',id);
  if (!worker || worker.role !== (kind==='limpieza'?'limpieza':'mantenimiento')) fail('Elegí un trabajador activo del área.');
  return id;
}
function record(task,user,action,note='') {
  task.events.push({actor:user.name,uid:user.id,at:new Date().toISOString(),action,note});
}
function transaction(work) {
  db.exec('BEGIN IMMEDIATE');
  try { const result=work(); db.exec('COMMIT'); return result; }
  catch(error) { db.exec('ROLLBACK'); throw error; }
}
const attempts = new Map();
const app = createServer(async (req,res) => {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  const json = (data,status=200) => { res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data)); };
  try {
    const path = new URL(req.url,'http://localhost').pathname;
    const method=req.method;
    const user=userFor(req);
    if (['POST','PUT','PATCH'].includes(method) && req.headers['sec-fetch-site']==='cross-site') fail('Solicitud externa rechazada.',403);
    if (path==='/api/login'&&method==='POST') {
      const ip=req.socket.remoteAddress;
      const previous=attempts.get(ip);
      const bucket=previous?.until>Date.now()?previous:{count:0,until:Date.now()+60_000};
      if (bucket.count>=12) fail('Probá de nuevo en un minuto.',429);
      attempts.set(ip,bucket); bucket.count++;
      const data=await read(req);
      const account=one('SELECT * FROM users WHERE email=?',clean(data.email,150).toLowerCase());
      const stored=account?.password || hash('invalid placeholder','0'.repeat(32));
      const candidate=hash(typeof data.password==='string'?data.password.slice(0,129):'',stored.split(':')[0]);
      if (!timingSafeEqual(Buffer.from(stored),Buffer.from(candidate)) || !account?.active) fail('Correo o contraseña incorrectos.',401);
      attempts.delete(ip);
      res.setHeader('Set-Cookie',sessionCookie(openSession(account),43200));
      return json(publicUser(account));
    }
    if (path==='/api/logout'&&method==='POST') {
      exec('DELETE FROM sessions WHERE token=?',cookie(req));
      res.setHeader('Set-Cookie',sessionCookie('',0)); return json({});
    }
    if (path==='/api/invites/accept' && method==='POST') {
      const {token,password,email}=await read(req);
      if (typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)) fail('Invitación inválida.');
      const {account,session}=transaction(()=>{
        const key=digest(token), invite=one('SELECT * FROM invites WHERE token=? AND expires>?',key,Date.now());
        if (!invite) fail('La invitación venció o ya se usó.',404);
        if (clean(email,150).toLowerCase()!==invite.email) fail('Usá el correo al que se envió la invitación.');
        const account=createUser({...invite,password});
        exec('DELETE FROM invites WHERE token=?',key);
        return {account,session:openSession(account)};
      });
      res.setHeader('Set-Cookie',sessionCookie(session,43200));
      return json(publicUser(account),201);
    }
    if (path.startsWith('/api/') && !user) fail('Iniciá sesión para continuar.',401);
    if (path==='/api/me'&&method==='GET') return json(publicUser(user));
    if (path==='/api/restaurant-orders'&&method==='POST') {
      if (!manager(user)) fail('Sin permiso.',403);
      const data=await read(req);
      const id=clean(data.id,36), stayId=clean(data.stayId,120);
      let destination=clean(data.destination,80);
      if (!/^[a-f0-9-]{36}$/.test(id)||(!stayId&&!destination)||!Array.isArray(data.lines)||!data.lines.length||data.lines.length>30) fail('Indicá el destino y entre 1 y 30 ítems.');
      const lines=data.lines.map(line=>{
        const name=clean(line?.name,120), quantity=line?.quantity, unit=line?.unit;
        if (!name||!Number.isSafeInteger(quantity)||quantity<1||quantity>999||!Number.isSafeInteger(unit)||unit<0||unit>99999999999) fail('Revisá los platos, cantidades y precios.');
        return {name,quantity,unit};
      });
      const amount=lines.reduce((sum,line)=>sum+line.quantity*line.unit,0);
      if (amount<1||amount>99999999999) fail('Revisá el total de la comanda.');
      const items=lines.map(line=>line.quantity+' × '+line.name);
      const created=transaction(()=>{
        const existing=one('SELECT author_id FROM kitchen_orders WHERE id=?',id);
        if (existing) {
          if (existing.author_id!==user.id) fail('La comanda ya existe.',409);
          return false;
        }
        const reception=JSON.parse(one('SELECT body FROM reception WHERE id=1').body);
        const date=day();
        if (stayId) {
          const stay=reception.stays.find(item=>item.id===stayId&&item.status==='En estadía');
          if (!stay) fail('La habitación ya no tiene una estadía activa.',409);
          destination='Habitación '+stay.room;
          stay.charges.push({id,description:items.join(' · '),amount,date,source:'Cocina'});
        }
        (reception.checks??=[]).push({id,destination,lines,amount,date,status:stayId?'Cargada a habitación':'Pendiente de cobro'});
        exec('INSERT INTO kitchen_orders(id,destination,items,notes,created_at,author,author_id) VALUES(?,?,?,?,?,?,?)',
          id,destination,JSON.stringify(items),clean(data.notes,500),new Date().toISOString(),user.name,user.id);
        exec('UPDATE reception SET body=?,version=version+1 WHERE id=1',JSON.stringify(reception));
        return true;
      });
      return json({id},created?201:200);
    }
    if (path==='/api/kitchen-rooms'&&method==='GET') {
      if (!manager(user)&&user.role!=='cocina') fail('Sin permiso.',403);
      const {stays}=JSON.parse(one('SELECT body FROM reception WHERE id=1').body);
      return json(stays.filter(stay=>stay.status==='En estadía').map(({id,room})=>({id,room})));
    }
    if (path==='/api/kitchen' && ['GET','POST'].includes(method)) {
      if (!manager(user)&&user.role!=='cocina') fail('Sin permiso.',403);
      if (method==='GET') {
        const rows=all("SELECT * FROM kitchen_orders WHERE status!='Listo' ORDER BY created_at")
          .concat(all("SELECT * FROM kitchen_orders WHERE status='Listo' ORDER BY updated_at DESC LIMIT 30"));
        return json(rows.map(row=>({...row,items:JSON.parse(row.items)})));
      }
      const data=await read(req);
      const id=clean(data.id,36);
      let destination=clean(data.destination,80);
      const items=Array.isArray(data.items)?data.items.map(item=>clean(item,160)).filter(Boolean):[];
      if (!/^[a-f0-9-]{36}$/.test(id)||!destination||!items.length||items.length>30) fail('Indicá la mesa o habitación y entre 1 y 30 platos.');
      const created=transaction(()=>{
        const existing=one('SELECT author_id FROM kitchen_orders WHERE id=?',id);
        if (existing) {
          if (existing.author_id!==user.id) fail('Pedido inválido.',409);
          return false;
        }
        const stayId=clean(data.stayId,120);
        const amount=data.amount;
        if (stayId) {
          if (!Number.isSafeInteger(amount)||amount<1||amount>99999999999) fail('Ingresá el importe total del pedido.');
          const reception=JSON.parse(one('SELECT body FROM reception WHERE id=1').body);
          const stay=reception.stays.find(item=>item.id===stayId&&item.status==='En estadía');
          if (!stay) fail('La estadía ya no está activa. Actualizá las habitaciones disponibles.',409);
          destination='Habitación '+stay.room;
          stay.charges.push({id,description:items.join(' · '),amount,date:day(),source:'Cocina'});
          exec('UPDATE reception SET body=?,version=version+1 WHERE id=1',JSON.stringify(reception));
        }
        exec('INSERT INTO kitchen_orders(id,destination,items,notes,created_at,author,author_id) VALUES(?,?,?,?,?,?,?)',
          id,destination,JSON.stringify(items),clean(data.notes,500),new Date().toISOString(),user.name,user.id);
        return true;
      });
      return json({id},created?201:200);
    }
    if (path.startsWith('/api/kitchen/') && method==='PATCH') {
      if (!manager(user)&&user.role!=='cocina') fail('Sin permiso.',403);
      const id=path.split('/').at(-1), {status}=await read(req);
      const previous={'En preparación':'Nuevo','Listo':'En preparación'}[status];
      if (!previous) fail('Estado inválido.');
      if (!exec('UPDATE kitchen_orders SET status=?,updated_at=?,updated_by=? WHERE id=? AND status=?',status,new Date().toISOString(),user.name,id,previous).changes) fail('El pedido cambió de estado. Actualizá la pantalla.',409);
      return json({});
    }

    if (path==='/api/invites' && method==='GET') {
      if (!manager(user)) fail('Sin permiso.',403);
      return json(all('SELECT email,name,role,expires FROM invites WHERE expires>? ORDER BY name',Date.now()).filter(item=>canInvite(user,item.role)));
    }
    if (path==='/api/invites' && method==='DELETE') {
      if (!manager(user)) fail('Sin permiso.',403);
      const {email}=await read(req);
      const address=clean(email,150).toLowerCase();
      const invite=one('SELECT role FROM invites WHERE email=?',address);
      if (invite&&!canInvite(user,invite.role)) fail('Sin permiso.',403);
      exec('DELETE FROM invites WHERE email=?',address);
      return json({});
    }
    if (path==='/api/invites' && method==='POST') {
      if (!manager(user)) fail('Sin permiso.',403);
      const data=await read(req);
      const email=clean(data.email,150).toLowerCase(), name=clean(data.name,100);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!name||!roles.includes(data.role)) fail('Completá nombre, correo y rol.');
      const previous=one('SELECT role FROM invites WHERE email=?',email);
      if (!canInvite(user,data.role)||(previous&&!canInvite(user,previous.role))) fail('Sin permiso.',403);
      if (one('SELECT id FROM users WHERE email=?',email)) fail('Ya existe una cuenta con ese correo.',409);
      const token=randomBytes(32).toString('hex');
      exec('INSERT INTO invites VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET token=excluded.token,name=excluded.name,role=excluded.role,expires=excluded.expires',digest(token),email,name,data.role,Date.now()+172800000);
      return json({token},201);
    }
    if (path==='/api/alerts' && method==='GET') {
      const visible=all('SELECT id,task,message,at,seen FROM alerts WHERE uid=? ORDER BY id DESC LIMIT 100',user.id).filter(n=>{const task=loadTask(n.task);return task?.status!=='Cancelada'&&canSee(user,task);});
      return json(visible);
    }
    if (path.startsWith('/api/alerts/') && method==='PATCH') {
      exec('UPDATE alerts SET seen=1 WHERE id=? AND uid=?',path.split('/').at(-1),user.id);
      return json({});
    }
    if (path==='/api/users') {
      if (!manager(user)) fail('Sin permiso.',403);
      if (method==='GET') return json(all('SELECT '+userCols+' FROM users ORDER BY name'));
      if (method==='POST'&&user.role==='admin') {createUser(await read(req));return json({},201);}
    }
    if (path.startsWith('/api/users/')&&method==='PATCH'&&user.role==='admin') {
      const id=path.split('/').at(-1);
      const data=await read(req);
      if (id===user.id || typeof data.active!=='boolean') fail('No se puede cambiar esta cuenta.');
      transaction(()=> {
        exec('UPDATE users SET active=? WHERE id=?',Number(data.active),id);
        if (!data.active) exec('DELETE FROM sessions WHERE uid=?',id);
      });
      return json({});
    }
    if (path==='/api/staff-profiles' && ['GET','POST'].includes(method)) {
      if (!manager(user)) fail('Sin permiso.',403);
      if (method==='GET') return json(all('SELECT id,name,role,active FROM staff_profiles ORDER BY name'));
      const data=await read(req), name=clean(data.name,100);
      if (!name || !['limpieza','mantenimiento'].includes(data.role)) fail('Ingresá el nombre y el área.');
      if (one('SELECT id FROM staff_profiles WHERE name=? COLLATE NOCASE AND role=? AND active=1',name,data.role)) fail('Ya existe un perfil activo con ese nombre y área.',409);
      const id='perfil:'+randomUUID();
      exec('INSERT INTO staff_profiles(id,name,role) VALUES(?,?,?)',id,name,data.role);
      return json({id,name,role:data.role,active:1},201);
    }
    if (path.startsWith('/api/staff-profiles/')&&method==='PATCH') {
      if (!manager(user)) fail('Sin permiso.',403);
      const id=path.split('/').at(-1), data=await read(req);
      if (typeof data.active!=='boolean') fail('Estado inválido.');
      if (!exec('UPDATE staff_profiles SET active=? WHERE id=?',Number(data.active),id).changes) fail('Perfil no encontrado.',404);
      return json({});
    }
    if (path==='/api/rooms'&&method==='GET') {
      return json(all('SELECT rooms.number,beds,rooms.photo,room_doors.photo AS doorPhoto FROM rooms LEFT JOIN room_doors USING(number)').map(r=>({...r,beds:JSON.parse(r.beds)})));
    }
    if (path.startsWith('/api/rooms/')&&method==='PUT') {
      if (!manager(user)) fail('Sin permiso.',403);
      const number=Number(path.split('/').at(-1)), data=await read(req);
      if (!Number.isInteger(number)||number<1||number>20||!Array.isArray(data.beds)) fail('Habitación inválida.');
      const beds=[...new Set(data.beds.map(b=>clean(b,30)).filter(Boolean))];
      if (beds.length>20) fail('Ingresá hasta 20 camas.');
      transaction(()=>{
        const current=one('SELECT photo FROM rooms WHERE number=?',number)?.photo||null;
        const image=photo(data.photo,'room:'+number)||current;
        exec('INSERT INTO rooms VALUES(?,?,?) ON CONFLICT(number) DO UPDATE SET beds=excluded.beds, photo=excluded.photo',number,JSON.stringify(beds),image);
        if (current&&image!==current) exec('DELETE FROM photos WHERE id=?',current);
        if (data.doorPhoto) {
          const previous=one('SELECT photo FROM room_doors WHERE number=?',number)?.photo;
          const door=photo(data.doorPhoto,'room:'+number);
          exec('INSERT INTO room_doors VALUES(?,?) ON CONFLICT(number) DO UPDATE SET photo=excluded.photo',number,door);
          if (previous) exec('DELETE FROM photos WHERE id=?',previous);
        }
      });
      return json({});
    }
    if (path==='/api/tasks'&&method==='GET') {
      const tasks=all('SELECT body FROM tasks').map(r=>JSON.parse(r.body));
      const visible=tasks.filter(t=>canSee(user,t));
      const names=new Map(all('SELECT id,name FROM users UNION ALL SELECT id,name FROM staff_profiles').map(a=>[a.id,a.name]));
      const bedGroup=t=>JSON.stringify([t.room,t.date,t.shift]);
      const bedProgress=new Map();
      for (const task of tasks) {
        if (task.kind!=='limpieza'||!task.bed||task.status==='Cancelada') continue;
        const key=bedGroup(task);
        const progress=bedProgress.get(key)||[0,0];
        progress[0]+=Number(task.status==='Hecho');
        progress[1]++;
        bedProgress.set(key,progress);
      }
      const now=Date.now();
      return json({today:day(),tasks:visible.map(t=>({
        ...t,assigneeName:names.get(t.assignee)||'',overdue:isOverdue(t,now),
        progress:t.kind==='limpieza'&&t.bed&&t.status!=='Cancelada'?bedProgress.get(bedGroup(t)):[0,0]
      }))});
    }
    if (path==='/api/tasks'&&method==='POST') {
      const data=await read(req);
      const kind=data.kind;
      if (!['limpieza','reparacion'].includes(kind)||(kind==='limpieza'&&!manager(user))) fail('No podés crear esta tarea.',403);
      const room=clean(data.room,60), details=clean(data.details), bed=clean(data.bed,40), date=clean(data.date,10), shift=clean(data.shift,30);
      if (!room || (kind==='limpieza'&&((!bed&&!details)||!shift||!/^\d{4}-\d{2}-\d{2}$/.test(date))) || (kind==='reparacion'&&(!details||!data.photo))) fail('Completá los datos de la tarea y adjuntá foto para reparaciones.');
      const id=clean(data.id,36);
      if (!/^[a-f0-9-]{36}$/.test(id)) fail('Identificador inválido.');
      return json(transaction(()=>{
        const existing=loadTask(id);
        if (existing) {
          if (existing.creator!==user.id) fail('Sin permiso.',403);
          return existing;
        }
        const linked=clean(data.linked,36);
        if (linked) {
          const related=loadTask(linked);
          if (!related || !canSee(user,related)) fail('No se encontró la tarea vinculada.',404);
        }
        const task={id,kind,room,bed,date:date||day(),shift,details,linked,urgent:data.urgent===true,assignee:manager(user)?assignee(data.assignee,kind):'',creator:user.id,status:'Pendiente',version:1,events:[]};
        if (kind==='reparacion'&&manager(user)) task.deadline=repairDeadline(data.deadline);
        task.before=photo(data.photo,id);
        record(task,user,'Creó la tarea');
        exec('INSERT INTO tasks VALUES(?,?)',id,JSON.stringify(task));
        alert(task.assignee,task,'Te asignaron '+taskName(task));
        return task;
      }),201);
    }
    if (path.startsWith('/api/tasks/')&&path.endsWith('/mentions')&&method==='GET') {
      const task=loadTask(path.split('/')[3]);
      if (!canSee(user,task)) fail('Tarea no encontrada.',404);
      return json(all('SELECT id,email,name,role FROM users WHERE active=1 ORDER BY name').filter(person=>person.id!==user.id&&(manager(user)||canSee(person,task))));
    }
    if (path.startsWith('/api/tasks/')&&method==='PATCH') {
      const id=path.split('/').at(-1), data=await read(req);
      return json(transaction(()=>{
        const t=loadTask(id);
        if (!t || !canSee(user,t)) fail('Tarea no encontrada.',404);
        if (t.version!==data.version) fail('La tarea cambió. Volvé a abrirla.',409);
        if (t.status==='Cancelada') fail('La tarea ya está cancelada.',409);
        if (data.action==='cancel'&&manager(user)) {
          t.status='Cancelada';
          record(t,user,'Canceló la tarea',clean(data.note));
        } else if (data.action==='deadline'&&manager(user)&&t.kind==='reparacion'&&t.status!=='Hecho') {
          t.deadline=repairDeadline(data.deadline);
          record(t,user,t.deadline?'Cambió el vencimiento':'Quitó el vencimiento',t.deadline.replace('T',' '));
        } else if (data.action==='assign'&&manager(user)&&t.status!=='Hecho') {
          const previous=t.assignee;
          t.assignee=assignee(data.assignee,t.kind);
          if (t.assignee!==previous) alert(t.assignee,t,'Te asignaron '+taskName(t));
          record(t,user,'Cambió la asignación',(t.assignee.startsWith('perfil:')?one('SELECT name FROM staff_profiles WHERE id=?',t.assignee):one('SELECT name FROM users WHERE id=?',t.assignee))?.name||'Sin asignar');
        } else if (data.action==='comment' && (manager(user)||t.assignee===user.id||t.creator===user.id)) {
          const note=clean(data.note);
          if (!note) fail('Escribí un comentario.');
          const recipientEmail=clean(data.mention,150).toLowerCase();
          if (recipientEmail) {
            const recipient=one('SELECT id,name,role FROM users WHERE email=? AND active=1',recipientEmail);
            if (!recipient) fail('Ese correo no pertenece a una cuenta activa.');
            if (!manager(user)&&!canSee(recipient,t)) fail('Recepción puede invitar a otra persona a ver esta tarea.',403);
            t.mentioned=[...new Set([...(t.mentioned||[]),recipient.id])];
            alert(recipient.id,t,user.name+' te mencionó en '+taskName(t));
            record(t,user,'Comentó para @'+recipient.name,note);
          } else record(t,user,'Comentó',note);
        } else if (data.action==='start'&&t.status==='Pendiente'&&(t.assignee===user.id||manager(user))) {
          t.status='En curso'; record(t,user,'Inició la tarea');
        } else if (data.action==='complete'&&['Pendiente','En curso'].includes(t.status)&&(t.assignee===user.id||manager(user))) {
          const note=clean(data.note);
          if (t.kind==='reparacion'&&!note) fail('Contá qué se arregló.');
          t.after=photo(data.photo,t.id);
          t.status=t.kind==='reparacion'?'Para revisar':'Hecho';
          record(t,user,t.kind==='reparacion'?'Registró el arreglo':t.bed?'Marcó la cama lista':'Marcó la limpieza lista',note);
        } else if (manager(user)&&t.status==='Para revisar'&&['approve','return'].includes(data.action)) {
          const note=clean(data.note);
          if (data.action==='return'&&!note) fail('Ingresá el motivo.');
          t.status=data.action==='approve'?'Hecho':'En curso'; record(t,user,data.action==='approve'?'Cerró la reparación':'Devolvió la reparación',note);
        } else fail('No podés ejecutar esta acción.',403);
        t.version++;exec('UPDATE tasks SET body=? WHERE id=?',JSON.stringify(t),id);
        return t;
      }));
    }
    if (path.startsWith('/api/photos/')&&method==='GET') {
      const row=one('SELECT * FROM photos WHERE id=?',path.split('/').at(-1));
      if (!row || (!row.task.startsWith('room:') && !canSee(user,loadTask(row.task)))) fail('Foto no encontrada.',404);
      res.writeHead(200,{'Content-Type':row.mime});return res.end(row.bytes);
    }
    if (path==='/api/reception') {
      if (!manager(user)) fail('Sin permiso.',403);
      if (method==='GET') {
        const row=one('SELECT version,body FROM reception WHERE id=1');
        if (new URL(req.url,'http://localhost').searchParams.get('since')===String(row.version)) return json({version:row.version});
        return json({version:row.version,data:JSON.parse(row.body)});
      }
      if (method==='PUT') {
        const {version,data,importOnly}=await read(req);
        validateReception(data);
        return json(transaction(()=>{
          const current=one('SELECT version,body FROM reception WHERE id=1');
          if (importOnly&&current.version!==0) fail('Ya existen datos compartidos. Conservá ambos respaldos y revisalos antes de importar.',409);
          if (version!==current.version) fail('Otro turno guardó cambios. Recargá antes de volver a guardar.',409);
          const previous=JSON.parse(current.body);
          data.blocks??=previous.blocks??[];
          data.checks??=previous.checks??[];
          validateOccupancy(data.stays,previous.stays,data.blocks);
          exec('UPDATE reception SET body=?,version=version+1 WHERE id=1',JSON.stringify(data));
          return {version:version+1};
        }));
      }
    }
    if (path.startsWith('/api/')) fail('Ruta no disponible.',404);
    if (method!=='GET') fail('Método inválido.',405);
    const receptionPage=path==='/recepcion'||path==='/restaurante';
    if (receptionPage && (!user||!manager(user))) {res.writeHead(302,{Location:'/'});return res.end();}
    const file=path==='/'?'public/index.html':receptionPage?'recepcion.html':/^\/(?:app\.js|theme\.css|fotos\/[\w-]+\.webp)$/.test(path)?'public'+path:null;
    if (!file) fail('Página no encontrada.',404);
    const mime=file.endsWith('.html')?'text/html; charset=utf-8':file.endsWith('.js')?'text/javascript; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':'image/webp';
    res.writeHead(200,{'Content-Type':mime});
    res.end(readFileSync(new URL(file,import.meta.url)));
  } catch(error) {
    if (!error.status) console.error(error);
    if (!res.headersSent) json({error:error.status?error.message:'No pudimos guardar o leer los datos.'},error.status||500);
    else res.end();
  }
});
const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const overlaps=(a,b)=>a.room===b.room&&a.from<b.to&&b.from<a.to;
function validateOccupancy(stays,previous,blocks) {
  const active=stay=>['Pendiente','Confirmada','En estadía'].includes(stay.status);
  const existing=new Map(previous.filter(active).map(stay=>[stay.id,stay]));
  const booked=stays.filter(active);
  if (new Set(stays.map(stay=>stay.id)).size!==stays.length) fail('Hay reservas con identificadores duplicados.');
  for (const block of blocks) {
    if (booked.some(stay=>overlaps(block,stay))) fail('La habitación '+block.room+' tiene una reserva en esas fechas y no se puede bloquear.',409);
    if (blocks.some(other=>other.id!==block.id&&overlaps(block,other))) fail('La habitación '+block.room+' ya tiene un bloqueo en esas fechas.',409);
  }
  for (const stay of booked) {
    const old=existing.get(stay.id);
    if (old&&old.room===stay.room&&old.from===stay.from&&old.to===stay.to) continue;
    if (!validDate(stay.from)||!validDate(stay.to)||stay.from>=stay.to) fail('Ingresá fechas válidas de entrada y salida.');
    const conflict=booked.some(other=>other.id!==stay.id&&other.room===stay.room&&stay.from<other.to&&other.from<stay.to);
    if (conflict) fail('La habitación '+stay.room+' ya tiene una reserva en esas fechas. Elegí otra habitación o cambiá las fechas.',409);
  }
}
function validateReception(d) {
  if (d?.version!==1 || !d.capacities || Array.isArray(d.capacities) || typeof d.capacities!=='object' || !['stays','sales','moves','closures'].every(k=>Array.isArray(d[k]))) fail('El respaldo de recepción no tiene el formato esperado.');
  const blocks=d.blocks??[];
  if (!Array.isArray(blocks)||blocks.some(b=>!b||typeof b.id!=='string'||!Number.isInteger(b.room)||b.room<1||b.room>20||!validDate(b.from)||!validDate(b.to)||b.from>=b.to||!clean(b.reason)||b.reason.length>500)||new Set(blocks.map(b=>b.id)).size!==blocks.length) fail('Revisá los datos de los bloqueos por reparación.');
  if (d.checks!==undefined&&(!Array.isArray(d.checks)||d.checks.some(c=>!c||typeof c.id!=='string'||typeof c.destination!=='string'||!validDate(c.date)||!Number.isSafeInteger(c.amount)||!['Pendiente de cobro','Cobrada','Cargada a habitación'].includes(c.status)||!Array.isArray(c.lines)||c.lines.some(l=>!l||typeof l.name!=='string'||!Number.isSafeInteger(l.quantity)||!Number.isSafeInteger(l.unit))))) fail('Hay cuentas de restaurante inválidas.');
  const validRow=r=>r && Number.isSafeInteger(r.amount)&&typeof r.date==='string';
  if (!d.stays.every(s=>s&&typeof s.id==='string'&&typeof s.name==='string'&&typeof s.status==='string'&&typeof s.from==='string'&&typeof s.to==='string'&&Number.isInteger(s.room)&&s.room>=1&&s.room<=20&&['rate','extra','discount'].every(k=>Number.isSafeInteger(s[k]))&&['payments','charges'].every(k=>Array.isArray(s[k])&&s[k].every(validRow))) || !d.sales.every(validRow) || !d.moves.every(validRow) || !d.closures.every(c=>c&&typeof c.date==='string'&&['opening','count','expected'].every(k=>Number.isSafeInteger(c[k])))) fail('El archivo contiene registros inválidos.');
}
app.listen(Number(process.env.PORT||3000),process.env.HOST||'127.0.0.1',()=>console.log('La Posta · Operaciones disponible'));
