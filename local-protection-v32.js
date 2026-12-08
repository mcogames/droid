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
 async function createSnapshot(){
  if(d.busy){d.pending=true;return}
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
   if(d.host?.snapshot)await createSnapshot();
   d.interval=setInterval(()=>{if(!document.hidden)void createSnapshot()},SNAPSHOT_INTERVAL);
   // Revalidar e atualizar a cópia viva ao retornar ao aplicativo.
   document.addEventListener('visibilitychange',()=>{
    if(!document.hidden){noteLocalChange();void createSnapshot()}
   });
   window.addEventListener('pageshow',()=>{noteLocalChange();void createSnapshot()});
   window.addEventListener('pagehide',()=>{try{if(d.host?.snapshot){const payload=clone(d.host.snapshot());const text=JSON.stringify(payload);const tx=d.db?.transaction(STORE,'readwrite');tx?.objectStore(STORE).put({id:'live',type:'live',schema:2,createdAt:now(),payload,size:new Blob([text]).size,hash:'pending-async-verification'});}}catch(e){}});
  }catch(e){d.lastError=String(e?.message||e);d.ready=false}
 }
 window.DroidLocalBackup={
  init(host){d.host=host;void startup()},
  noteLocalChange,
  async snapshotNow(){await createSnapshot();return this.status()},
  async history(){return (await all()).filter(x=>x.type==='snapshot').sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).map(({id,createdAt,hash,size})=>({id,createdAt,hash,size}))},
  async verify(id){
   const row=await get(id||'live');if(!row)throw new Error('Cópia não encontrada.');
   const text=JSON.stringify(row.payload),digest=await hash(text);
   if(digest!==row.hash)throw new Error('Hash divergente: cópia corrompida.');
   await validatePayload(JSON.parse(text));
   return {valid:true,createdAt:row.createdAt,hash:digest,size:row.size};
  },
  status(){return {ready:d.ready,busy:d.busy,lastSaved:d.lastSaved,lastSnapshot:d.lastSnapshot,lastError:d.lastError,count:d.count,intervalMs:SNAPSHOT_INTERVAL}},
  debugState(){return this.status()}
 };
})();
