import assert from 'node:assert/strict'

export async function protocolErasureChecks({context,ready,saveEvidence}) {
 const observations=[]
 const peer=await context.newPage(), eraser=await context.newPage()
 const errors=[]
 peer.on('pageerror',e=>errors.push(e.message));eraser.on('pageerror',e=>errors.push(e.message))
 try {
 for(const protocol of [999,null,'future']) for(const method of ['purge','retire','otherScopes','freshPurge','freshOtherScopes']) {
  await ready(peer);await ready(eraser)
  const name='protocol-erasure-'+crypto.randomUUID()
  await peer.evaluate(async name=>{globalThis.erasurePeer=await syncTest.registryRecoveryBrowser({name});await erasurePeer.live();await erasurePeer.raw.write('B','private','previous-user');globalThis.erasureOld=erasurePeer.raw.withScopeEpoch('A',await erasurePeer.raw.scopeRegistry.epoch('A'))},name)
  const receipt=await eraser.evaluate(async({name,protocol,method})=>{
   const a=await syncTest.indexedDbAdapter({name}),registry=syncTest.openedScopeRegistry({adapter:a,deployment:'test'})
   await a.outbox('B',s=>s.entries.push({id:'private-write',name:'x:write',args:'{"private":true}',fingerprint:'rows\nwrite',createdAt:Date.now()}))
   const r=indexedDB.open(name),raw=await new Promise((yes,no)=>{r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error)})
   await new Promise((yes,no)=>{const tx=raw.transaction('scopes','readwrite');const s=tx.objectStore('scopes');protocol===null?s.delete(['storage-protocol']):s.put(protocol,['storage-protocol']);tx.oncomplete=yes;tx.onabort=()=>no(tx.error)})
   raw.close()
   try {
    if(method.startsWith('fresh')) {
     const input=syncTest.indexedDbAdapter({name}),fresh=syncTest.openedScopeRegistry({adapter:input,deployment:'test'})
     if(method==='freshOtherScopes')try{return await fresh.purgeOtherScopes({keep:'B'})}finally{fresh.close()}
     const kit=syncTest.createKit({adapter:fresh.adapter,scope:'A',client:{onUpdate(){const stop=()=>{};return Object.assign(stop,{unsubscribe:stop,getCurrentValue:()=>[]})},mutation:async()=>null}})
     try{return await kit.purge()}finally{await kit.close().catch(()=>{});fresh.close()}
    }
    return method==='purge'?await a.eraseIncompatibleStorage():method==='retire'?await a.scopeRegistry.transition('A','retire'):await registry.purgeOtherScopes({keep:'B'})}
   finally{registry.close();await a.close()}
  },{name,protocol,method})
  assert.equal(receipt.code,'STORAGE_ERASED');assert.equal(receipt.storageErased,true)
  const result=await peer.evaluate(async name=>{
   const f=erasurePeer
   try {
    await new Promise(r=>setTimeout(r,50))
    const state=f.rows.utils.getState(),writes=f.rows.utils.getWriteState()
    const absent=!(await indexedDB.databases()).some(d=>d.name===name)
    let fenced=false;try{await erasureOld.write('A','resurrect','secret')}catch(e){fenced=e.code==='STORAGE_UNAVAILABLE'||e.code==='SCOPE_RETIRED'}
    return {state:state.status,storageUnavailable:!!writes.storageUnavailable,rows:f.rows.toArray.length,fenced,absent}
   }finally{await f.close()}
  },name)
  assert.equal(result.rows,1);assert.equal(result.fenced,true);assert.equal(result.absent,true)
  assert.ok(result.storageUnavailable||result.state==='stale')
  // Reopen the deleted store and inspect every raw key: no previous user's rows or commands.
  const rawEmpty=await eraser.evaluate(async name=>{
   const a=await syncTest.indexedDbAdapter({name})
   try {
    if(await a.read('B','private')!==undefined || (await a.outbox('B',s=>s.entries)).length) return false
    const r=indexedDB.open(name),db=await new Promise((yes,no)=>{r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error)})
    try{return await new Promise((yes,no)=>{const tx=db.transaction(['scopes','outbox'],'readonly'),out=tx.objectStore('outbox').getAll(),rows=tx.objectStore('scopes').getAll();tx.oncomplete=()=>yes(out.result.length===0&&!JSON.stringify(rows.result).includes('previous-user'));tx.onabort=()=>no(tx.error)})}finally{db.close()}
   }finally{await a.close();await new Promise((yes,no)=>{const r=indexedDB.deleteDatabase(name);r.onsuccess=yes;r.onerror=()=>no(r.error)})}
  },name)
  assert.equal(rawEmpty,true);observations.push({protocol,method,receipt,...result,rawEmpty})
 }
 assert.deepEqual(errors,[]);saveEvidence('phase27e-protocol-erasure',observations);return true
 }finally{await peer.close();await eraser.close()}
}
