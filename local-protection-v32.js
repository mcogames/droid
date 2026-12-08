/* Droid Tycoon v32.0 — Local Protection Engine (Phase 1)
   IndexedDB replica + 5-minute snapshots. localStorage remains canonical during migration.
   No OAuth credentials or secrets are stored by this module. */
(()=>{'use strict';
 const DB_NAME='droidtycoon_protection_v32';
 const DB_VERSION=1;
 const STORE='records';
 const SNAPSHOT_INTERVAL=5*60*1000;
 const KEEP_SNAPSHOTS=5;
 const d={db:null,host:null,ready:false,busy:false,pending:false,timer:null,interval:null,lastSaved:null,lastSnapshot:null,lastError:'',count:0};
 const now=()=>new Date().toISOString();
 const clone=x=>JSON.parse(JSON.stringify(x));
 function openDb(){
  return new Promise((resolve,reject)=>{
   if(!('indexedDB' in window))return reject(new Error('IndexedDB não está disponível neste navegador.'));
   const req=indexedDB.open(DB_NAME,DB_VERSION);
   req.onupgradeneeded=()=>{
    const db=req.result;
    if(!db.objectStoreNames.contains(STORE))db.createObjectStore(STORE,{keyPath:'id'});
   };
   req.onsuccess=()=>resolve(req.result);
   req.onerror=()=>reject(req.error||new Error('Não foi possível abrir o banco local de proteção.'));
   req.onblocked=()=>reject(new Error('A atualização do banco local está bloqueada por outra aba.'));
  });
 }
 function txDone(tx){
  return new Promise((resolve,reject)=>{
   tx.oncomplete=()=>resolve();
   tx.onerror=()=>reject(tx.error||new Error('Falha na transação IndexedDB.'));
   tx.onabort=()=>reject(tx.error||new Error('Transação IndexedDB cancelada.'));
  });
 }
 async function put(record){
  const tx=d.db.transaction(STORE,'readwrite');
  tx.objectStore(STORE).put(record);
  await txDone(tx);
 }
 async function get(id){
  return new Promise((resolve,reject)=>{
   const tx=d.db.transaction(STORE,'readonly'),req=tx.objectStore(STORE).get(id);
   req.onsuccess=()=>resolve(req.result||null);
   req.onerror=()=>reject(req.error||new Error('Falha ao ler cópia local.'));
  });
 }
 async function all(){
  return new Promise((resolve,reject)=>{
   const tx=d.db.transaction(STORE,'readonly'),req=tx.objectStore(STORE).getAll();
   req.onsuccess=()=>resolve(req.result||[]);
   req.onerror=()=>reject(req.error||new Error('Falha ao listar cópias locais.'));
  });
 }
 async function remove(id){
  const tx=d.db.transaction(STORE,'readwrite');tx.objectStore(STORE).delete(id);await txDone(tx);
 }
 async function hash(text){
  if(!crypto?.subtle)throw new Error('SHA-256 indisponível neste contexto seguro.');
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,'0')).join('');
 }
 async function validatePayload(payload){
  if(!payload||payload.schema!==2||!Array.isArray(payload.accounts)||!payload.accounts.length)
   throw new Error('Estrutura de backup inválida: contas não encontradas.');
  if(!d.host?.validate||!d.host.validate(payload))
   throw new Error('O validador da aplicação rejeitou a cópia.');
  return true;
 }
 async function trimSnapshots(){
  const rows=(await all()).filter(x=>x.type==='snapshot').sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
  for(const row of rows.slice(KEEP_SNAPSHOTS))await remove(row.id);
  d.count=Math.min(rows.length,KEEP_SNAPSHOTS);
 }
 async function saveLive(){
  if(!d.host?.snapshot)throw new Error('A aplicação ainda não disponibilizou os dados para proteção.');
  const payload=clone(d.host.snapshot());
  await validatePayload(payload);
  const text=JSON.stringify(payload);
  const digest=await hash(text);
  const record={id:'live',type:'live',schema:2,createdAt:now(),hash:digest,size:new Blob([text]).size,payload};
  await put(record);
  const check=await get('live');
  if(!check||check.hash!==digest||await hash(JSON.stringify(check.payload))!==digest)
   throw new Error('A cópia local imediata não passou na verificação de leitura.');
  d.lastSaved=record.createdAt;d.lastError='';
  return record;
 }
 async function createSnapshotUnlocked(mode='auto'){
  if(d.busy){d.pending=false;return}
  // One shared policy for every tab: automatic snapshots respect 5 minutes;
  // manual clicks are immediate but de-duplicated for 15 seconds;
  // restore checkpoints are always forced because they protect destructive actions.
  if(mode!=='checkpoint'){
   const rows=(await all()).filter(x=>x.type==='snapshot').sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
   const recent=rows[0],recentAt=recent?.createdAt?Date.parse(recent.createdAt):0;
   const minGap=mode==='manual'?15*1000:SNAPSHOT_INTERVAL;
   if(recentAt && Date.now()-recentAt<minGap){
    d.count=Math.min(KEEP_SNAPSHOTS,rows.length);
    d.lastSnapshot=recent.createdAt;
    return {skipped:true,reason:'recent-snapshot',createdAt:recent.createdAt};
   }
  }
  d.busy=true;
  try{
   const live=await saveLive();
   const createdAt=now();
   const id='snap-'+Date.now()+'-'+Math.random().toString(36).slice(2,8);
   const record={...live,id,type:'snapshot',createdAt,sourceHash:live.hash};
   await put(record);
   const check=await get(id);
   if(!check||check.hash!==record.hash||await hash(JSON.stringify(check.payload))!==record.hash)
    throw new Error('O snapshot histórico falhou na verificação de leitura.');
   await validatePayload(check.payload);
   // Teste de restauração isolado: desserializa e valida, sem aplicar ao estado ativo.
   const restored=JSON.parse(JSON.stringify(check.payload));
   await validatePayload(restored);
   d.lastSnapshot=createdAt;d.lastError='';
   await trimSnapshots();
  }catch(e){d.lastError=String(e?.message||e)}
  finally{
   d.busy=false;
   if(d.pending){d.pending=false;queueLiveSave()}
  }
 }
 async function createSnapshot(mode='auto'){
  const run=()=>createSnapshotUnlocked(mode);
  if(navigator.locks?.request){
   return navigator.locks.request('droidtycoon-v32-snapshot', {mode:'exclusive'}, run);
  }
  // Fallback for browsers without Web Locks: use the per-tab guard and DB-level
  // recent-snapshot check. Modern Chromium/Firefox/Safari use the lock above.
  return run();
 }
 let liveTimer=null;
 function queueLiveSave(){
  clearTimeout(liveTimer);
  liveTimer=setTimeout(async()=>{
   try{await saveLive()}catch(e){d.lastError=String(e?.message||e)}
  },250);
 }
 function noteLocalChange(){
  if(!d.ready)return;
  queueLiveSave();
 }
 async function startup(){
  try{
   d.db=await openDb();
   try{await navigator.storage?.persist?.()}catch(e){}
   d.ready=true;
   // Ao abrir/recarregar, só cria histórico se não houver snapshot recente.
   const existing=(await all()).filter(x=>x.type==='snapshot').sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
   d.count=Math.min(KEEP_SNAPSHOTS,existing.length);
   d.lastSnapshot=existing[0]?.createdAt||null;
   const last=existing[0]?.createdAt?Date.parse(existing[0].createdAt):0;
   if(d.host?.snapshot && (!last || Date.now()-last>=SNAPSHOT_INTERVAL))await createSnapshot();
   else { try{await saveLive()}catch(e){d.lastError=String(e?.message||e)} }
   d.interval=setInterval(()=>{if(!document.hidden)void createSnapshot()},SNAPSHOT_INTERVAL);
   // Ao voltar à aba, atualiza somente a cópia ativa; não cria histórico extra.
   document.addEventListener('visibilitychange',()=>{
    if(!document.hidden)noteLocalChange();
   });
   window.addEventListener('pageshow',()=>noteLocalChange());
   // Não iniciar gravações assíncronas no pagehide: o navegador pode encerrar a página antes do commit.
  }catch(e){d.lastError=String(e?.message||e);d.ready=false}
 }
 function panelHtml(){
  const s=d.ready?'Armazenamento local disponível':'Inicializando proteção local';
  const err=d.lastError?`<p class="mini-note" role="alert">${String(d.lastError).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}</p>`:'';
  return `<section class="card card-pad dt-security-panel" id="dt-security-panel" style="margin-top:17px">
   <div class="drive-heading"><div><h3>🛡 Central de Segurança</h3><p class="muted small">Auditoria, histórico e recuperação das cópias deste dispositivo e do Google Drive.</p></div><span class="drive-state ${d.ready?'on':'warning'}">${s}</span></div>
   ${err}
   <div class="grid-3 dt-security-layers">
    <div class="card card-pad"><strong>01 · Dados ativos</strong><p class="mini-note">Espelho local IndexedDB</p><b>${d.lastSaved?new Date(d.lastSaved).toLocaleString('pt-BR'):'Aguardando gravação'}</b></div>
    <div class="card card-pad"><strong>02 · Histórico local</strong><p class="mini-note">Snapshots independentes</p><b>${d.count}/5 versões</b></div>
    <div class="card card-pad"><strong>03 · Google Drive</strong><p class="mini-note">Histórico remoto</p><b id="dt-drive-security-status">${escapeHtml(window.DroidDrive?.debugState?.().auto?"Sincronização ativa":window.DroidDrive?.debugState?.().connected?"Conectado · aguardando":"Não conectado")}</b></div>
   </div>
   <div class="utility-bar dt-security-actions">
    <button class="btn" type="button" data-local-backup-action="snapshot" ${!d.ready||d.busy?'disabled':''}>Criar backup agora</button>
    <button class="btn secondary" type="button" data-local-backup-action="audit" ${!d.ready||d.busy?'disabled':''}>Verificar tudo</button>
    <button class="btn ghost" type="button" data-local-backup-action="history" ${!d.ready||d.busy?'disabled':''}>Atualizar histórico</button><button class="btn ghost" type="button" data-local-backup-action="remote-history">Histórico do Drive</button>
   </div>
   <div id="dt-security-audit" class="dt-security-results" aria-live="polite"></div>
   <div id="dt-security-history" class="dt-security-history"></div><div id="dt-security-remote-history" class="dt-security-history"></div>
  </section>`;
 }
 function escapeHtml(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
 async function auditAll(){
  const rows=(await all()).filter(x=>x.type==='snapshot').sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
  d.count=Math.min(KEEP_SNAPSHOTS,rows.length);
  d.lastSnapshot=rows[0]?.createdAt||null;
  const results=[];
  const live=await get('live');
  if(live){
   try{await thisVerify(live);results.push({name:'Cópia ativa',valid:true})}
   catch(e){results.push({name:'Cópia ativa',valid:false,error:e.message})}
  }else results.push({name:'Cópia ativa',valid:false,error:'Não encontrada'});
  for(const row of rows){
   try{await thisVerify(row);results.push({id:row.id,name:new Date(row.createdAt).toLocaleString('pt-BR'),valid:true})}
   catch(e){results.push({id:row.id,name:new Date(row.createdAt).toLocaleString('pt-BR'),valid:false,error:e.message})}
  }
  return results;
 }
 async function thisVerify(row){
  const text=JSON.stringify(row.payload),digest=await hash(text);
  if(digest!==row.hash)throw new Error('Hash SHA-256 divergente');
  await validatePayload(JSON.parse(text));
  const test=JSON.parse(text);
  await validatePayload(test);
  return {valid:true,hash:digest};
 }
 async function restore(id){
  const row=await get(id);
  if(!row||row.type!=='snapshot')throw new Error('Versão histórica não encontrada.');
  await thisVerify(row);
  if(!confirm('Restaurar esta versão? Antes, o estado atual será preservado como um novo snapshot. A restauração substituirá os dados de todas as contas deste navegador.'))return {cancelled:true};
  await createSnapshot('checkpoint');
  if(d.lastError)throw new Error('Não foi possível preservar o estado atual antes da restauração: '+d.lastError);
  if(!d.host?.applySnapshot||!d.host.applySnapshot(clone(row.payload)))throw new Error('A aplicação não conseguiu restaurar esta versão.');
  await saveLive();
  await createSnapshot('checkpoint');
  return {restored:true,createdAt:row.createdAt};
 }
 async function renderHistory(){
  const target=document.getElementById('dt-security-history');if(!target)return;
  const rows=(await all()).filter(x=>x.type==='snapshot').sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
  d.count=Math.min(KEEP_SNAPSHOTS,rows.length);
  d.lastSnapshot=rows[0]?.createdAt||null;
  target.innerHTML=`<h4 class="subheading">Histórico local · ${rows.length}/5</h4>`+(rows.length?rows.map(row=>`<div class="details-line dt-security-history-row"><span><strong>${escapeHtml(new Date(row.createdAt).toLocaleString('pt-BR'))}</strong><small class="mini-note"> ${escapeHtml((row.size/1024).toFixed(1))} KB · SHA-256 ${escapeHtml(String(row.hash).slice(0,14))}…</small></span><button class="btn ghost small" type="button" data-local-backup-action="restore" data-backup-id="${escapeHtml(row.id)}">Restaurar</button></div>`).join(''):'<p class="mini-note">Nenhum snapshot histórico disponível ainda.</p>');
 }
 async function runAudit(){
  const target=document.getElementById('dt-security-audit');if(!target)return;
  target.innerHTML='<p class="mini-note">Verificando cópia ativa e histórico local…</p>';
  const results=await auditAll();
  target.innerHTML=`<div class="dt-audit-summary"><strong>Resultado da auditoria local</strong><span>${results.filter(x=>x.valid).length}/${results.length} verificações válidas · 1 ativa + ${Math.max(0,results.length-1)} históricas</span></div>`+results.map(x=>`<div class="details-line"><span>${escapeHtml(x.name)}</span><b class="${x.valid?'dt-audit-ok':'dt-audit-fail'}">${x.valid?'Íntegra':'Falha'}</b></div>${x.error?`<p class="mini-note">${escapeHtml(x.error)}</p>`:''}`).join('');
  await renderHistory();
 }
 document.addEventListener('click',async e=>{
  const b=e.target.closest('[data-local-backup-action]');if(!b)return;
  const action=b.dataset.localBackupAction;
  try{
   b.disabled=true;
   if(action==='snapshot'){await createSnapshot('manual');await renderHistory();if(d.lastError)throw new Error(d.lastError)}
   if(action==='audit')await runAudit();
   if(action==='history')await renderHistory();
   if(action==='remote-history'){
    const target=document.getElementById('dt-security-remote-history');
    if(!window.DroidDrive?.history)throw new Error('Histórico remoto indisponível.');
    const rows=await window.DroidDrive.history();
    target.innerHTML='<h4 class="subheading">Histórico Google Drive · '+rows.length+'/5</h4>'+(rows.length?rows.map(x=>'<div class="details-line"><span>'+escapeHtml(x.name)+'</span><small>'+escapeHtml(x.modifiedTime||'')+'</small></div>').join(''):'<p class="mini-note">Nenhuma versão remota encontrada ou Google Drive não conectado.</p>');
   }
   if(action==='restore'){const result=await restore(b.dataset.backupId);if(result.restored){alert('Versão restaurada. O estado anterior foi preservado no histórico.');location.reload()}}
  }catch(err){d.lastError=String(err?.message||err);alert('Falha na operação de backup: '+d.lastError)}
  finally{b.disabled=false}
 });
 window.DroidLocalBackup={
  init(host){d.host=host;void startup()},
  noteLocalChange,
  panelHtml,
  async snapshotNow(){await createSnapshot('manual');return this.status()},
  async history(){return (await all()).filter(x=>x.type==='snapshot').sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).map(({id,createdAt,hash,size})=>({id,createdAt,hash,size}))},
  async audit(){return auditAll()},
  async restore(id){return restore(id)},
  async verify(id){const row=await get(id||'live');if(!row)throw new Error('Cópia não encontrada.');return {...await thisVerify(row),createdAt:row.createdAt,hash:row.hash,size:row.size};},
  status(){return {ready:d.ready,busy:d.busy,lastSaved:d.lastSaved,lastSnapshot:d.lastSnapshot,lastError:d.lastError,count:d.count,intervalMs:SNAPSHOT_INTERVAL}},
  debugState(){return this.status()}
 };
})();
