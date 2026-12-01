const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const states = ['Pendiente','En curso','Para revisar','Hecho'];
const menuToggle=$('menu-toggle');
function setMenu(open) {
  menuToggle.setAttribute('aria-expanded',String(open));
}
menuToggle.onclick=()=>setMenu(menuToggle.getAttribute('aria-expanded')!=='true');
const roles = {admin:'Administración',recepcion:'Recepción',limpieza:'Limpieza',mantenimiento:'Mantenimiento',cocina:'Cocina'};
let user, tasks=[], workers=[], today='', page='mine', filter={}, rooms=[];
let taskFilter='all';
let staffProfiles=[], kitchenOrders=[], knownOrders=null;
let pendingKitchen=0;
const hasKitchen=()=>canManage()||user?.role==='cocina';
const sectionIcons={mine:'📌',kitchen:'🍔',cleaning:'🧹',maintenance:'🛠️',history:'🕘',rooms:'🚪',profiles:'⚙️',users:'👥',guide:'📖'};
const areaPages={limpieza:'cleaning',mantenimiento:'maintenance'};
const kitchenStates=['Nuevo','En preparación','Listo'];
async function refreshKitchen() {
  const orders=await api('kitchen');
  const newOrders=orders.filter(o=>o.status==='Nuevo');
  if (knownOrders) {
    const arrived=newOrders.filter(o=>!knownOrders.has(o.id));
    if (arrived.length) notify(arrived.length===1?'Nuevo pedido de '+arrived[0].destination+'.':arrived.length+' pedidos nuevos en Cocina.');
  }
  knownOrders=new Set(orders.map(o=>o.id));
  kitchenOrders=orders;
  pendingKitchen=newOrders.length;
  const tab=$('nav').querySelector('[data-section="kitchen"]');
  if (tab) tab.textContent=kitchenTabLabel();
}
const kitchenTabLabel=()=>pendingKitchen?'🍔 Cocina ('+pendingKitchen+')':'🍔 Cocina';
const canManage = () => ['admin','recepcion'].includes(user?.role);
const roomName = room => /^\d+$/.test(room) ? 'Habitación '+room : room;
const title = t => roomName(t.room)+(t.kind==='limpieza'?(t.bed?' · Cama '+t.bed:' · Limpieza'):' · Reparación');
const dateTimeFormatter=new Intl.DateTimeFormat('es-AR',{timeZone:'America/Argentina/Buenos_Aires',dateStyle:'short',timeStyle:'short'});
const formatTime = value => dateTimeFormatter.format(new Date(value));
async function api(path,method='GET',body) {
  let response, data;
  try {
    response=await fetch('/api/'+path,{method,signal:AbortSignal.timeout(method==='GET'?12000:25000),headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
    data=await response.json();
  } catch {
    throw new Error(method==='GET'?'No pudimos cargar los datos. Revisá la conexión e intentá de nuevo.':'No pudimos confirmar el cambio. Revisá si quedó guardado antes de repetirlo.');
  }
  if (!response.ok) throw new Error(data.error);
  return data;
}
function action(label, run, primary=false) {
  const button=document.createElement('button');
  button.type='button'; button.textContent=label;
  if (primary) button.className='primary';
  button.onclick=run;
  return button;
}
function notify(text) { $('notice').textContent=text; }
let notifications=[], lastAlert=null, invitations=[];
const bell=$('notification-button');
async function refreshAlerts() {
  notifications=await api('alerts');
  const unread=notifications.filter(n=>!n.seen).length;
  bell.textContent=unread?'🔔 Notificaciones ('+unread+')':'🔔 Notificaciones';
  const newest=notifications[0];
  if (newest&&lastAlert!==null&&newest.id>lastAlert) notify(newest.message);
  lastAlert=Math.max(lastAlert||0,newest?.id||0);
}
bell.onclick=async ()=>{
  try {
    await refreshAlerts();
    modal('Notificaciones','<div id="notification-list" class="notification-list"></div>');
    const list=$('notification-list');
    if (!notifications.length) list.textContent='Todavía no tenés notificaciones.';
    for (const item of notifications) {
      const entry=action(item.message+' · '+formatTime(item.at),async ()=>{
        try {
          await api('alerts/'+item.id,'PATCH',{});
          await refresh();
          const task=tasks.find(t=>t.id===item.task);
          if (task) showTask(task);
        } catch(error){$('error').textContent=error.message;}
      });
      if (!item.seen) entry.classList.add('unread');
      list.append(entry);
    }
  } catch(error) {notify(error.message);}
};
let refreshPending, renderedState;
function viewState() {
  if (page==='kitchen') return JSON.stringify(kitchenOrders);
  if (page==='profiles') return JSON.stringify(staffProfiles);
  if (page==='users') return JSON.stringify([workers,invitations]);
  if (page==='rooms'||page==='guide') return '';
  return JSON.stringify([today,tasks.map(t=>[t.id,t.version,t.assigneeName,t.progress,t.overdue])]);
}
function canRedraw() {
  return !document.hidden&&!$('modal').open&&!$('workspace').matches(':active')
    &&!$('actions').contains(document.activeElement);
}
async function refresh(background=false) {
  if (refreshPending) {
    if (background) return;
    await refreshPending.catch(()=>{});
    return refresh();
  }
  const pending=loadUpdates(background);
  refreshPending=pending;
  try { await pending; }
  finally { refreshPending=null; }
}
async function loadUpdates(background) {
  if (background&&canManage()&&page==='profiles') staffProfiles=await api('staff-profiles');
  if (background&&page==='users'&&canManage()) [workers,invitations]=await Promise.all([api('users'),api('invites')]);
  if (user.role==='cocina') {
    await refreshKitchen();
  } else {
    const [result]=await Promise.allSettled([api('tasks'),refreshAlerts(),...(hasKitchen()?[refreshKitchen()]:[])]);
    if (result.status==='fulfilled') {
      tasks=result.value.tasks;
      today=result.value.today;
    } else if (!background) throw result.reason;
  }
  if (!background||(canRedraw()&&viewState()!==renderedState)) render();
}
async function enter(account) {
  user=account;
  page=user.role==='cocina'||(hasKitchen()&&location.hash==='#cocina')?'kitchen':areaPages[user.role]||'mine';
  filter={};
  await Promise.all([
    api('rooms').then(value=>{rooms=value;}),
    ...(canManage()?[api('users').then(value=>{workers=value;}),api('staff-profiles').then(value=>{staffProfiles=value;})]:[]),
    ...(canManage()?[api('invites').then(value=>{invitations=value;})]:[])
  ]);
  $('login').hidden=true; $('workspace').hidden=false; $('logout').hidden=false;bell.hidden=user.role==='cocina';$('invite').hidden=true;
  await refresh();
}
$('sign-in').onsubmit=async event=>{
  event.preventDefault();
  try { await enter(await api('login','POST',Object.fromEntries(new FormData(event.target))));event.target.reset();notify(''); }
  catch(error) { notify(error.message); }
};
$('logout').onclick=async ()=>{
  try {await api('logout','POST');location.reload();}
  catch(error) {notify(error.message);}
};
function personOptions(kind, selected='') {
  const role=kind==='limpieza'?'limpieza':'mantenimiento';
  const option=(person,label)=>`<option value="${esc(person.id)}" ${person.id===selected?'selected':''}>${esc(label)}</option>`;
  const accounts=workers.filter(w=>w.role===role&&w.active).map(w=>option(w,w.name));
  const profiles=staffProfiles.filter(w=>w.role===role&&w.active).map(w=>option(w,w.name+' (sin cuenta)'));
  const inactive=[...workers,...staffProfiles].find(w=>w.id===selected&&!w.active);
  return '<option value="">Sin asignar</option>'+
    (accounts.length?'<optgroup label="Con cuenta">'+accounts.join('')+'</optgroup>':'')+
    (profiles.length?'<optgroup label="Perfiles por nombre">'+profiles.join('')+'</optgroup>':'')+
    (inactive?option(inactive,inactive.name+' (inactivo)'):'');
}
function render() {
  renderedState=viewState();
  const nav=$('nav');
  const tabs=[
    ...(user.role==='cocina'?[]:[['mine','Mis tareas']]),
    ...Object.entries(areaPages).filter(([role])=>canManage()||role===user.role).map(([role,view])=>[view,roles[role]]),
    ...(hasKitchen()?[['kitchen','Cocina']]:[]),
    ...(canManage()?[['rooms','Habitaciones'],['history','Historial de tareas'],['users','Equipo y accesos'],['profiles','Configuración']]:[]),
    ['guide','Guía de uso']
  ];
  nav.replaceChildren(...tabs.map(([value,label])=>{
    const b=action(value==='kitchen'?kitchenTabLabel():sectionIcons[value]+' '+label,()=>{
      setMenu(false);
      if (page===value) return;
      page=value; filter={}; taskFilter='all'; render();
      window.scrollTo({top:0});
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        $('list').animate([{opacity:.72,transform:'translateY(7px)'},{opacity:1,transform:'translateY(0)'}],{duration:200,easing:'ease-out'});
      }
    });
    b.dataset.section=value;
    if (value===page) b.setAttribute('aria-current','page');
    return b;
  }));
  if (canManage()) {
    const link=document.createElement('a');
    link.className='button';link.dataset.section='reception';link.href='/recepcion';link.textContent='📋 Recepción y caja';nav.querySelector('[data-section="mine"]').after(link);
    const restaurant=document.createElement('a');
    restaurant.className='button';
    restaurant.dataset.section='Restaurante';
    restaurant.href='/restaurante';
    restaurant.textContent='🍽️ Restaurante';
    nav.querySelector('[data-section="kitchen"]').before(restaurant);
  }
  const list=$('list'), actions=$('actions');
  $('heading').textContent=sectionIcons[page]+' '+tabs.find(([value])=>value===page)[1];
  $('page-intro').classList.remove('with-photo');
  const images={mine:'Fachada',cleaning:'habitacion',maintenance:'Patio-y-jardin',kitchen:'Restaurante'};
  const image=$('section-photo');
  image.hidden=!images[page];
  if (images[page]) {
    const src='/fotos/'+images[page]+'.webp';
    if (image.getAttribute('src')!==src) image.src=src;
  }
  $('summary').hidden=page!=='mine';
  $('task-progress').hidden=true;
  list.dataset.view=page;
  list.replaceChildren();actions.replaceChildren();
  if (page==='guide') {
    renderGuide(list);
    return;
  }
  if (page==='kitchen') {
    renderKitchen(actions,list);
    return;
  }
  if (page==='cleaning'||page==='maintenance') {
    renderArea(actions,list,page==='cleaning');
    return;
  }
  if (page==='rooms') {
    $('summary').hidden=false;
    $('summary').textContent='Camas, fotos de las puertas y acceso a bloqueos por reparación.';
    for (let number=1;number<=20;number++) {
      const current=rooms.find(r=>r.number===number);
      const card=document.createElement('article');
      card.className='card room-card';
      const door=current?.doorPhoto
        ? `<img src="/api/photos/${esc(current.doorPhoto)}" alt="Puerta de la habitación ${number}" loading="lazy" decoding="async">`
        : '<span class="door-outline" aria-hidden="true"></span>';
      card.innerHTML=`<div class="room-door${current?.doorPhoto?' has-door-photo':''}">${door}<h2>Habitación <strong>${number}</strong></h2></div><p>${current?.beds.length?'Camas: '+esc(current.beds.join(', ')):'Camas sin configurar'}</p>`;
      card.append(action('Editar ficha',()=>{
        modal('Habitación '+number,'<form><label>Camas separadas por comas<input name="beds" placeholder="A, B, C" value="'+esc(current?.beds.join(', '))+'"></label><label>Foto de la puerta con su número<input type="file" name="doorPhoto" accept="image/*"></label><button class="primary">Guardar habitación</button></form>');
        bindForm(async data=>{
          await api('rooms/'+number,'PUT',{beds:data.beds.split(','),doorPhoto:await photoData(data.doorPhoto)});
          rooms=await api('rooms');
        });
      }));
      const block=document.createElement('a');
      block.className='button';
      block.href='/recepcion?bloquear='+number;
      block.textContent='Bloquear por reparación';
      card.append(block);
      list.append(card);
    }
    return;
  }
  if (page==='profiles') {
    $('summary').hidden=false;
    $('summary').textContent='Perfiles por nombre para asignar trabajos de limpieza y mantenimiento.';
    actions.append(action('Agregar perfil',()=>{
      modal('Agregar perfil','<form><label>Nombre<input name="name" maxlength="100" required></label><label>Área<select name="role"><option value="limpieza">Limpieza</option><option value="mantenimiento">Mantenimiento</option></select></label><button class="primary">Guardar perfil</button></form>');
      bindForm(async data=>{await api('staff-profiles','POST',data);staffProfiles=await api('staff-profiles');});
    },true));
    if (!staffProfiles.length) list.innerHTML='<section class="empty-state"><h2>Todavía no hay perfiles</h2><p>Agregá un nombre para empezar a asignarle trabajos desde el tablero.</p></section>';
    for (const person of staffProfiles) {
      const card=document.createElement('article');
      card.className='card account-card';
      card.innerHTML=`<h2>${esc(person.name)}</h2><p>${esc(roles[person.role])} · ${person.active?'Activo':'Inactivo'}</p>`;
      card.append(action(person.active?'Desactivar':'Reactivar',async ()=>{
        if (person.active&&!confirm('¿Desactivar el perfil de '+person.name+'?')) return;
        try {
          await api('staff-profiles/'+person.id,'PATCH',{active:!person.active});
          staffProfiles=await api('staff-profiles');render();
        } catch(error){notify(error.message);}
      }));
      list.append(card);
    }
    return;
  }
  if (page==='users') {
    $('summary').hidden=false;
    $('summary').textContent='Cargá los correos del personal para que entren desde sus celulares.';
    actions.append(action('Invitar por correo',()=>inviteForm(),true));
    if (user.role==='admin') actions.append(action('Crear cuenta con contraseña',accountForm));
    for (const invitation of invitations) {
      const card=document.createElement('article');
      card.className='card account-card';
      card.innerHTML=`<p class="tag" data-state="En curso">Invitación pendiente</p><h2>${esc(invitation.name)}</h2><p>${esc(invitation.email)} · ${esc(roles[invitation.role])}</p>`;
      card.append(action('Generar otro enlace',()=>inviteForm(invitation)),action('Revocar invitación',async ()=>{
        if (!confirm('¿Revocar la invitación de '+invitation.name+'?')) return;
        try {await api('invites','DELETE',{email:invitation.email});invitations=await api('invites');render();}
        catch(error){notify(error.message);}
      }));
      list.append(card);
    }
    for (const w of workers) {
      const card=document.createElement('article');
      card.className='card account-card';
      card.innerHTML=`<h2>${esc(w.name)}</h2><p>${esc(roles[w.role])} · ${w.active?'Activa':'Inactiva'}</p><p>${esc(w.email)}</p>`;
      if (user.role==='admin'&&w.id!==user.id) card.append(action(w.active?'Desactivar':'Reactivar',async ()=>{
        if (!confirm('¿Cambiar el acceso de '+w.name+'?')) return;
        try {await api('users/'+w.id,'PATCH',{active:!w.active});workers=await api('users');render();}
        catch(error){notify(error.message);}
      }));
      list.append(card);
    }
    return;
  }
  actions.append(action('Reportar problema',()=>taskForm('reparacion')));
  let items=tasks.filter(t=>page==='mine'?(t.assignee===user.id || t.creator===user.id && !t.assignee) && t.status!=='Cancelada' && (t.status!=='Hecho'||t.date===today):['Hecho','Cancelada'].includes(t.status));
  if (page==='mine') {
    const done=items.filter(t=>t.status==='Hecho').length;
    $('summary').textContent=`Hola, ${user.name}`;
    const pending=items.filter(t=>t.status==='Pendiente'||t.status==='En curso').length;
    const review=items.filter(t=>t.status==='Para revisar').length;
    const progress=$('task-progress');
    progress.hidden=false;
    const stats=[
      ['pending',pending,'Por completar'],
      ['review',review,'Para revisar'],
      ['done',done,'Listas hoy']
    ];
    progress.replaceChildren(...stats.map(([key,count,label])=>{
      const button=action('',()=>{
        taskFilter=taskFilter===key?'all':key;
        render();
        $('task-progress').querySelector('[data-filter="'+key+'"]')?.focus();
      });
      button.dataset.filter=key;
      button.setAttribute('aria-pressed',String(taskFilter===key));
      button.innerHTML=`<strong>${count}</strong><span>${label}</span>`;
      return button;
    }));
    if (taskFilter!=='all') {
      actions.append(action('Mostrar todas',()=>{taskFilter='all';render();}));
      items=items.filter(t=>taskFilter==='pending'?['Pendiente','En curso'].includes(t.status):taskFilter==='review'?t.status==='Para revisar':t.status==='Hecho');
    }
  } else {
    const controls=document.createElement('form');
    controls.className='task-filters';
    controls.innerHTML=`<label>Habitación, sector o responsable<input name="query" type="search" value="${esc(filter.query)}"></label><label>Fecha<input name="date" type="date" value="${esc(filter.date)}"></label><label>Área<select name="kind"><option value="">Todas</option><option value="limpieza">Limpieza</option><option value="reparacion">Mantenimiento</option></select></label><button>Filtrar</button>`;
    controls.elements.kind.value=filter.kind||'';
    controls.onsubmit=event=>{event.preventDefault();filter=Object.fromEntries(new FormData(controls));render();};
    actions.append(controls);
    items=items.filter(t=>(!filter.query||[t.room,roomName(t.room),t.assigneeName,t.details].join(' ').toLowerCase().includes(filter.query.toLowerCase()))&&(!filter.date||t.date===filter.date)&&(!filter.kind||t.kind===filter.kind));
  }
  items.sort((a,b)=>Number(b.urgent)-Number(a.urgent)||Number(b.date===today)-Number(a.date===today)||states.indexOf(a.status)-states.indexOf(b.status));
  if (!items.length) {
    const empty=document.createElement('section');
    empty.className='empty-state';
    const mine=page==='mine';
    const lead=mine?(taskFilter==='all'?'Todavía no tenés tareas asignadas':'No hay tareas en este estado'):page==='history'?'Todavía no hay tareas finalizadas o canceladas':'No se encontraron tareas';
    const detail=mine&&taskFilter!=='all'?'Elegí otro estado o tocá Mostrar todas.':mine?(canManage()?'Abrí Limpieza o Mantenimiento para ver las tareas del equipo.':'Las tareas que te asigne recepción aparecerán acá.'):'Probá ajustar los filtros.';
    empty.innerHTML=`<h2>${lead}</h2><p>${detail}</p>`;
    list.append(empty);
    return;
  }
  list.append(...items.map(task=>cardFor(task)));
}
function renderGuide(list) {
  list.innerHTML=`<section class="card guide-card"><h2>Dar acceso al equipo</h2><ol>
    <li>Entrá en <strong>Equipo y accesos → Invitar por correo</strong>. Escribí el nombre y el correo de la persona y elegí su rol.</li>
    <li>Tocá <strong>Generar invitación</strong>. Usá <strong>Abrir correo</strong> para enviar el enlace desde tu correo, o copiá el enlace y compartilo con la persona. Vale 48 horas y se usa una sola vez.</li>
    <li>Desde el celular, la persona abre el enlace, escribe el correo de la invitación y elige su contraseña. Al tocar <strong>Activar y entrar</strong>, queda conectada y se abre su área.</li>
  </ol></section>
  <section class="card guide-card"><h2>Asignar y dar seguimiento</h2><ol>
    <li>Recepción o Administración abre <strong>Limpieza</strong> o <strong>Mantenimiento</strong>, indica qué hay que hacer y elige un responsable con cuenta.</li>
    <li>El trabajador ve la tarea asignada en su sección y en <strong>Mis tareas</strong>. Puede iniciarla, marcar la limpieza lista o registrar qué reparó.</li>
    <li>Recepción o Administración revisa los arreglos y los cierra o devuelve. En <strong>Mantenimiento</strong>, si se pasa la fecha y hora límite antes del cierre, la tarea queda en rojo como <strong>Vencida · Incompleta</strong>.</li>
  </ol></section>`;
}
function renderKitchen(actions,list) {
  $('summary').hidden=false;
  $('summary').textContent='Pedidos con hora de entrada y estado de preparación.';
  actions.append(action('Nuevo pedido',kitchenForm,true));
  const formatter=new Intl.DateTimeFormat('es-AR',{timeZone:'America/Argentina/Buenos_Aires',hour:'2-digit',minute:'2-digit'});
  for (const status of kitchenStates) {
    const group=document.createElement('section');
    group.className='group kitchen-column';
    group.dataset.state=status;
    const orders=kitchenOrders.filter(order=>order.status===status);
    group.innerHTML='<h2>'+esc(status)+' <span>'+orders.length+'</span></h2>';
    if (!orders.length) group.innerHTML+='<p class="kitchen-empty">Sin pedidos</p>';
    for (const order of orders) {
      const card=document.createElement('article');card.className='card kitchen-card';
      card.innerHTML=`<p class="tag" data-state="${status==='Listo'?'Hecho':status==='Nuevo'?'Pendiente':'En curso'}">Pedido a las ${esc(formatter.format(new Date(order.created_at)))}</p>
        <h3>${esc(order.destination)}</h3>
        <ul>${order.items.map(item=>'<li>'+esc(item)+'</li>').join('')}</ul>
        ${order.notes?'<p class="kitchen-notes">'+esc(order.notes)+'</p>':''}
        <small>${esc(formatTime(order.created_at))} · ${esc(order.author)}</small>
        ${order.updated_at?'<small>Actualizado '+esc(formatTime(order.updated_at))+' · '+esc(order.updated_by)+'</small>':''}`;
      if (status!=='Listo') {
        const next=status==='Nuevo'?'En preparación':'Listo';
        card.append(action(status==='Nuevo'?'Empezar a preparar':'Marcar listo',async event=>{
          event.currentTarget.disabled=true;
          try {await api('kitchen/'+order.id,'PATCH',{status:next});await refresh();notify('Pedido actualizado.');}
          catch(error){notify(error.message);await refresh().catch(()=>{});}
        },true));
      }
      group.append(card);
    }
    list.append(group);
  }
}
async function kitchenForm() {
  const id=crypto.randomUUID();
  try {
    const occupied=await api('kitchen-rooms');
    const options=occupied.map(stay=>`<option value="${esc(stay.id)}">Habitación ${esc(stay.room)}</option>`).join('');
    modal('Nuevo pedido',`<form><label>Cargar a una habitación<select name="stayId"><option value="">Sin cargo a habitación</option>${options}</select></label>
      <label id="order-destination">Mesa, habitación o mostrador<input name="destination" placeholder="Ej. Mesa 4" maxlength="80" required></label>
      <label id="order-amount" hidden>Importe total del pedido<input name="amount" type="number" min="0.01" max="999999999.99" step="0.01"></label>
      <label>Platos y cantidades, uno por renglón<textarea name="items" placeholder="2 milanesas con papas" maxlength="4900" rows="4" required></textarea></label>
      <label>Notas para Cocina<textarea name="notes" placeholder="Ej. Una sin sal" maxlength="500"></textarea></label>
      <button class="primary">Cargar pedido</button></form>`);
    const fields=$('form-area').querySelector('form').elements;
    fields.stayId.onchange=()=>{
      const charge=Boolean(fields.stayId.value);
      $('order-destination').hidden=charge;
      $('order-amount').hidden=!charge;
      fields.destination.required=!charge;
      fields.amount.required=charge;
    };
    bindForm(data=>{
      const stay=occupied.find(item=>item.id===data.stayId);
      return api('kitchen','POST',{id,stayId:data.stayId,amount:stay?Math.round(Number(data.amount)*100):undefined,
        destination:stay?'Habitación '+stay.room:data.destination,items:data.items.split(/\r?\n/),notes:data.notes});
    });
  } catch(error){notify(error.message);}
}
function renderArea(actions,list,cleaning) {
  $('summary').hidden=false;
  $('summary').textContent=cleaning?'Camas y sectores, por estado.':'Reparaciones, fotos y trabajos para revisar.';
  if (cleaning&&canManage()) actions.append(action('Nueva limpieza',()=>taskForm('limpieza'),true));
  actions.append(action('Reportar problema',()=>taskForm('reparacion'),!cleaning));
  const items=tasks.filter(t=>t.kind===(cleaning?'limpieza':'reparacion')&&t.status!=='Cancelada')
    .sort((a,b)=>Number(b.overdue)-Number(a.overdue)||Number(b.urgent)-Number(a.urgent)||(b.events[0]?.at||'').localeCompare(a.events[0]?.at||''));
  if (!cleaning) {
    const overdue=items.filter(t=>t.overdue).length;
    if (overdue) $('summary').textContent+=' · '+overdue+(overdue===1?' tarea vencida':' tareas vencidas');
  }
  for (const status of states) {
    const group=document.createElement('section');
    group.className='group kitchen-column';
    group.dataset.state=status;
    const entries=items.filter(t=>t.status===status);
    group.innerHTML='<h2>'+status+' <span>'+entries.length+'</span></h2>';
    if (!entries.length) group.innerHTML+='<p class="kitchen-empty">Sin tareas</p>';
    for (const task of entries) {
      const card=cardFor(task,true);
      const mayAct=canManage()||task.assignee===user.id;
      if (mayAct&&['Pendiente','En curso'].includes(status)) {
        const starting=status==='Pendiente';
        if (starting||cleaning) card.append(action(starting?'Iniciar tarea':task.bed?'Marcar cama lista':'Marcar limpieza lista',async event=>{
          const button=event.currentTarget;
          button.disabled=true;
          try {
            await api('tasks/'+task.id,'PATCH',{version:task.version,action:starting?'start':'complete'});
            await refresh();
            notify('Tarea actualizada.');
          } catch(error) {
            notify(error.message);
            await refresh().catch(()=>{});
          } finally {button.disabled=false;}
        },true));
      }
      group.append(card);
    }
    list.append(group);
  }
}
function deadlineDisplay(task) {
  if (task.kind!=='reparacion'||!task.deadline) return '';
  return `<p class="task-deadline">${task.overdue?'<strong>Vencida · Incompleta</strong><br>':''}Límite: ${esc(formatTime(task.deadline+'-03:00'))}</p>`;
}
const deadlineField=(value='')=>`<label>Fecha y hora límite (hora de Córdoba)<input type="datetime-local" name="deadline" value="${esc(value)}"></label>`;
function cardFor(t,area=false) {
  const card=document.createElement('article');
  card.className='card task-card';
  card.classList.toggle('task-overdue',Boolean(t.overdue));
  const [done,total]=t.progress;
  card.innerHTML=`${deadlineDisplay(t)}<p class="tag" data-state="${esc(t.status)}" data-urgent="${t.urgent}">${t.urgent?'Urgente · ':''}${t.kind==='limpieza'?'Limpieza':'Mantenimiento'} · ${esc(t.status)}</p><h2>${esc(title(t))}</h2>${area&&t.details?'<p class="task-instructions">'+esc(t.details)+'</p>':''}${area&&t.events[0]?.at?'<small>Cargada '+esc(formatTime(t.events[0].at))+'</small>':''}<p>${esc(t.assigneeName||'Sin asignar')} · ${esc(t.date)} ${esc(t.shift)}</p>${total?`<progress value="${done}" max="${total}" aria-label="Camas listas"></progress><p>${done} de ${total} camas listas</p>`:''}`;
  card.append(action(['Hecho','Cancelada'].includes(t.status)?'Ver registro':'Abrir tarea',()=>showTask(t),!area));
  return card;
}
function modal(title, content) {
  $('form-area').innerHTML=`<h2>${esc(title)}</h2>`+content;
  $('error').textContent='';
  if (!$('modal').open) $('modal').showModal();
}
$('close').onclick=()=>$('modal').close();
const dismissibleDialog=$('modal');
let pointerStartedOutside=false;
function outsideDialog(event) {
  if (event.target!==dismissibleDialog) return false;
  const bounds=dismissibleDialog.getBoundingClientRect();
  return event.clientX<bounds.left||event.clientX>=bounds.right||
    event.clientY<bounds.top||event.clientY>=bounds.bottom;
}
dismissibleDialog.addEventListener('pointerdown',event=>{
  pointerStartedOutside=outsideDialog(event);
});
dismissibleDialog.addEventListener('click',event=>{
  if (pointerStartedOutside&&outsideDialog(event)) dismissibleDialog.close();
  pointerStartedOutside=false;
});

function bindForm(send) {
  const form=$('form-area').querySelector('form');
  form.onsubmit=async event=>{
    event.preventDefault();
    const data=Object.fromEntries(new FormData(form));
    const button=form.querySelector('button');
    button.disabled=true;
    $('error').textContent='';
    try {await send(data);$('modal').close();await refresh();notify('Cambios guardados.');}
    catch(error){$('error').textContent=error.message;}
    finally {button.disabled=false;}
  };
}
const photoField=(required=false)=>`<label>Foto <input type="file" name="photo" accept="image/*" ${required?'required':''}></label>`;
async function photoData(file) {
  if (!file?.size) return undefined;
  if (file.size>25_000_000) throw Error('Elegí una foto de menos de 25 MB.');
  const bitmap=await createImageBitmap(file).catch(()=>{throw Error('No pudimos abrir la foto. Probá con JPG, PNG o WebP.');});
  const scale=Math.min(1,1400/Math.max(bitmap.width,bitmap.height));
  const canvas=document.createElement('canvas');
  canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
  canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
  bitmap.close();
  return canvas.toDataURL('image/jpeg',.83);
}
function taskForm(kind, related) {
  const bed=kind==='limpieza', id=crypto.randomUUID();
  const choices=[...Array.from({length:20},(_,i)=>String(i+1)),...['Pileta','Predio','Bar Barroco','Otro sector']];
  modal(bed?'Asignar limpieza':'Reportar problema',`<form><label>Habitación o sector<select name="room">${choices.map(r=>`<option value="${r}" ${related?.room===r?'selected':''}>${roomName(r)}</option>`).join('')}</select></label>
  ${bed?'<label>Cama (opcional)<input name="bed" list="bed-list" placeholder="Ej. A" maxlength="40"><datalist id="bed-list"></datalist></label><label>Qué hay que limpiar<textarea name="details" maxlength="500" placeholder="Ej. Repasar el baño o limpiar el sector de mesas"></textarea></label><label>Fecha<input type="date" name="date" value="'+today+'" required></label><label>Turno<select name="shift"><option>Mañana</option><option>Tarde</option><option>Noche</option></select></label>':'<label>Ubicación exacta y qué pasó<textarea name="details" maxlength="500" required></textarea></label>'+photoField(true)}
  <label class="inline"><input type="checkbox" name="urgent"> Urgente</label>
  ${canManage()?'<label>Responsable<select name="assignee">'+personOptions(kind)+'</select></label>'+(!bed?deadlineField():''):''}
  <button class="primary">Guardar tarea</button></form>`);
  if (bed) {
    const roomField=$('form-area').querySelector('[name=room]');
    const updateBeds=()=>{
      const beds=rooms.find(r=>String(r.number)===roomField.value)?.beds||[];
      $('bed-list').innerHTML=beds.map(value=>'<option value="'+esc(value)+'"></option>').join('');
    };
    roomField.onchange=updateBeds;
    updateBeds();
  }
  bindForm(async data=>api('tasks','POST',{...data,id,kind,linked:related?.id,urgent:data.urgent==='on',photo:await photoData(data.photo)}));
}
function showTask(t) {
  const doorPhoto=rooms.find(r=>String(r.number)===t.room)?.doorPhoto;
  const mayAct=canManage()||t.assignee===user.id;
  const open=states.slice(0,2).includes(t.status);
  modal(title(t),`<p>${esc(t.status)} · ${esc(t.assigneeName||'Sin asignar')}</p>
  ${deadlineDisplay(t)}
  ${t.details?'<p>'+esc(t.details)+'</p>':''}
  ${t.kind==='limpieza'&&t.bed?'<ol><li>Retirá la ropa usada.</li><li>Cambiá sábanas y fundas.</li><li>Revisá faltantes o daños.</li></ol>':''}
  ${!t.before&&!t.after&&doorPhoto?'<img class="photo" src="/api/photos/'+esc(doorPhoto)+'" alt="Puerta de la habitación">':''}
  ${t.before?'<img class="photo" src="/api/photos/'+esc(t.before)+'" alt="Foto del problema">':''}
  ${t.after?'<img class="photo" src="/api/photos/'+esc(t.after)+'" alt="Foto del trabajo realizado">':''}
  <div class="buttons" id="task-buttons"></div>
  <h3>Historial</h3><ul>${t.events.map(e=>`<li>${esc(formatTime(e.at))} · ${esc(e.actor)} · ${esc(e.action)} ${esc(e.note)}</li>`).join('')}</ul>`);
  const buttons=$('task-buttons');
  if (t.status==='Cancelada') return;
  const patch=(data)=>api('tasks/'+t.id,'PATCH',{version:t.version,...data});
  const direct=async (button,data)=>{
    button.disabled=true;
    try {await patch(data);$('modal').close();await refresh();notify('Cambios guardados.');}
    catch(error){$('error').textContent=error.message;}
    finally {button.disabled=false;}
  };
  if (mayAct||t.creator===user.id) {
    buttons.append(action('Comentar o mencionar',async ()=>{
      try {
        const people=await api('tasks/'+t.id+'/mentions');
        const choices=people.map(person=>'<option value="'+esc(person.email)+'">@'+esc(person.name)+'</option>').join('');
        modal('Comentario interno','<form><label>Comentario<textarea name="note" maxlength="500" required></textarea></label><label>Mencionar a<select name="mention"><option value="">Sin mención</option>'+choices+'</select></label><button class="primary">Publicar comentario</button></form>');
        bindForm(data=>patch({action:'comment',note:data.note,mention:data.mention}));
      } catch(error){$('error').textContent=error.message;}
    }));
  }
  if (mayAct&&open) {
    if (t.status==='Pendiente') buttons.append(action('Iniciar',event=>direct(event.currentTarget,{action:'start'})));
    if (t.kind==='limpieza') {
      buttons.append(action(t.bed?'Marcar cama lista':'Marcar limpieza lista',event=>direct(event.currentTarget,{action:'complete'}),true));
      buttons.append(action('Reportar problema',()=>taskForm('reparacion',t)));
    } else buttons.append(action('Registrar arreglo',()=>{
      modal('Registrar arreglo','<form><label>¿Qué arreglaste?<textarea name="note" maxlength="500" required></textarea></label>'+photoField()+'<button class="primary">Enviar a revisión</button></form>');
      bindForm(async data=>patch({action:'complete',note:data.note,photo:await photoData(data.photo)}));
    },true));
  }
  if (canManage()) {
    const cancel=action('Cancelar tarea',()=>{
      modal('Cancelar tarea','<p>La tarea saldrá de las listas activas y quedará en el historial.</p><form><label>Motivo (opcional)<textarea name="note" maxlength="500"></textarea></label><button class="danger-action">Confirmar cancelación</button></form>');
      bindForm(data=>patch({action:'cancel',note:data.note}));
    });
    cancel.classList.add('danger-action');
    buttons.append(cancel);
  }
  if (canManage()&&t.status!=='Hecho') {
    if (t.kind==='reparacion') buttons.append(action('Editar vencimiento',()=>{
      modal('Vencimiento de la reparación','<form>'+deadlineField(t.deadline)+'<button class="primary">Guardar vencimiento</button></form>');
      bindForm(data=>patch({action:'deadline',deadline:data.deadline}));
    }));
    buttons.append(action('Asignar o reasignar',()=>{
      modal('Asignación','<form><label>Responsable<select name="assignee">'+personOptions(t.kind,t.assignee)+'</select></label><button class="primary">Guardar asignación</button></form>');
      bindForm(data=>patch({action:'assign',assignee:data.assignee}));
    }));
    if (t.status==='Para revisar') {
      buttons.append(action('Cerrar reparación',event=>direct(event.currentTarget,{action:'approve'}),true));
      buttons.append(action('Devolver',()=>{
        modal('Devolver tarea','<form><label>Motivo<textarea name="note" maxlength="500" required></textarea></label><button>Devolver</button></form>');
        bindForm(data=>patch({action:'return',note:data.note}));
      }));
    }
  }
}
function inviteForm(person) {
  const allowed=Object.entries(roles).filter(([role])=>user.role==='admin'||['limpieza','mantenimiento','cocina'].includes(role));
  modal('Invitar al equipo',`<form><label>Nombre<input name="name" required></label><label>Correo de la persona<input name="email" type="email" required></label><label>Área o rol<select name="role">${allowed.map(([role,label])=>`<option value="${role}">${label}</option>`).join('')}</select></label><button class="primary">Generar invitación</button></form>`);
  const form=$('form-area').querySelector('form');
  if (person) {
    form.elements.name.value=person.name;
    form.elements.email.value=person.email;
    form.elements.role.value=person.role;
  }
  form.onsubmit=async event=>{
    event.preventDefault();
    const button=form.querySelector('button');
    button.disabled=true;
    const data=Object.fromEntries(new FormData(form));
    try {
      const {token}=await api('invites','POST',data);
      invitations=await api('invites');
      render();
      const link=new URL('/',location.origin);
      link.hash='invitar='+token;
      modal('Invitación lista','<p>El enlace sirve una sola vez y vence en 48 horas.</p><label>Enlace de activación<input id="invite-link" readonly value="'+esc(link.href)+'"></label><div id="invite-actions" class="buttons"></div>');
      $('invite-actions').append(action('Copiar enlace',async ()=>{
        try {await navigator.clipboard.writeText(link.href);$('error').textContent='Enlace copiado.';}
        catch { $('invite-link').select(); }
      }));
      const mail=document.createElement('a');
      mail.className='button';mail.textContent='Abrir correo';
      mail.href='mailto:'+encodeURIComponent(data.email)+'?subject='+encodeURIComponent('Tu cuenta en La Posta del Jesuita')+'&body='+encodeURIComponent('Hola, '+data.name+'. Te invitamos a La Posta del Jesuita para el área de '+roles[data.role]+'. Abrí este enlace desde tu celular, usá '+data.email+' y elegí una contraseña. El enlace vence en 48 horas.\n\n'+link.href);
      $('invite-actions').append(mail);
    } catch(error) { $('error').textContent=error.message; }
    finally { button.disabled=false; }
  };
}
function accountForm() {
  modal('Crear cuenta','<form><label>Nombre<input name="name" required></label><label>Correo<input name="email" type="email" required></label><label>Rol<select name="role">'+Object.entries(roles).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')+'</select></label><label>Contraseña inicial<input name="password" type="password" minlength="12" maxlength="128" autocomplete="new-password" required></label><button class="primary">Crear cuenta</button></form>');
  bindForm(async data=>{await api('users','POST',data);workers=await api('users');});
}
const inviteToken=new URLSearchParams(location.hash.slice(1)).get('invitar');
if (inviteToken) {
  $('invite').hidden=false;
  $('accept-invite').onsubmit=async event=>{
    event.preventDefault();
    const data=Object.fromEntries(new FormData(event.target));
    const button=event.target.querySelector('button');button.disabled=true;
    try {
      const account=await api('invites/accept','POST',{...data,token:inviteToken});
      history.replaceState(null,'','/');
      if (account.role==='recepcion') {location.assign('/recepcion');return;}
      await enter(account);
      event.target.reset();notify('Tu cuenta ya está activa.');
    } catch(error){notify(error.message);}
    finally {button.disabled=false;}
  };
} else {
  try { await enter(await api('me')); } catch { $('login').hidden=false; }
}
async function pollUpdates() {
  try {
    if (user&&!document.hidden) await refresh(true);
  } catch {
    // Keep the current view available during a connection interruption.
  } finally {
    setTimeout(pollUpdates,7000);
  }
}
setTimeout(pollUpdates,7000);
