import assert from 'node:assert/strict'

export async function protocolErasureChecks({context,ready,saveEvidence}) {
 const observations=[]
 const peer=await context.newPage(), eraser=await context.newPage()
 const errors=[]
 peer.on('pageerror',e=>errors.push(e.message));eraser.on('pageerror',e=>errors.push(e.message))
 try {
 // One cell per erasure entry point; each incompatible marker shape (newer, missing,
 // non-numeric) is exercised at least once. Marker parsing itself is unit tested.
 for(const [protocol,method] of [[999,'purge'],['future','retire'],[null,'otherScopes'],[null,'freshPurge'],['future','freshOtherScopes']]) {
  await ready(peer);await ready(eraser)
  const name='protocol-erasure-'+crypto.randomUUID()
  await peer.evaluate(async name=>{globalThis.erasurePeer=await syncTest.registryRecoveryBrowser({name});await erasurePeer.live();await erasurePeer.raw.write('B','private','previous-user');globalThis.erasureOld=erasurePeer.raw.withScopeEpoch('A',await erasurePeer.raw.scopeRegistry.epoch('A'))},name)
  const receipt=await eraser.evaluate(async({name,protocol,method})=>{
   const a=await syncTest.indexedDbAdapter({name}),registry=syncTest.openedScopeRegistry({adapter:a,deployment:'test'})
   globalThis.erasureCleanupFailures=[]
   const closeIncompatible=async(owner,label)=>{
    try{await owner.close()}
    catch(error){
     if(!(error instanceof syncTest.PersistenceUnavailableError)||error.code!=='STORAGE_UNAVAILABLE'||error.reason!=='unsupported')throw error
     erasureCleanupFailures.push({owner:label,code:error.code,reason:error.reason})
    }
   }
   await a.outbox('B',s=>s.entries.push({id:'private-write',name:'x:write',args:'{"private":true}',fingerprint:'rows\nwrite',createdAt:Date.now()}))
   const r=indexedDB.open(name),raw=await new Promise((yes,no)=>{r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error)})
   await new Promise((yes,no)=>{const tx=raw.transaction('scopes','readwrite');const s=tx.objectStore('scopes');if(protocol===null)s.delete(['storage-protocol']);else s.put(protocol,['storage-protocol']);tx.oncomplete=yes;tx.onabort=()=>no(tx.error)})
   raw.close()
   try {
    if(method.startsWith('fresh')) {
     const input=syncTest.indexedDbAdapter({name}),fresh=syncTest.openedScopeRegistry({adapter:input,deployment:'test'})
     if(method==='freshOtherScopes')try{return await fresh.purgeOtherScopes({keep:'B'})}finally{await closeIncompatible(fresh,'fresh-registry')}
     const kit=syncTest.createKit({adapter:fresh.adapter,scope:'A',client:{onUpdate(){const stop=()=>{};return Object.assign(stop,{unsubscribe:stop,getCurrentValue:()=>[]})},mutation:async()=>null}})
     try{return await kit.purge()}finally{try{await closeIncompatible(kit,'fresh-kit')}finally{await closeIncompatible(fresh,'fresh-registry')}}
    }
    return method==='purge'?await a.eraseIncompatibleStorage():method==='retire'?await a.scopeRegistry.transition('A','retire'):await registry.purgeOtherScopes({keep:'B'})}
   finally{await registry.close();await a.close()}
  },{name,protocol,method})
  assert.equal(receipt.code,'STORAGE_ERASED');assert.equal(receipt.storageErased,true)
  const cleanupFailures=await eraser.evaluate(()=>erasureCleanupFailures)
  // A failed registry open acquired no resources; close preserves the erasure receipt.
  assert.deepEqual(cleanupFailures.filter(failure=>failure.owner==='fresh-registry'),[])
  const result=await peer.evaluate(async name=>{
   const f=erasurePeer
   try {
    await new Promise(r=>setTimeout(r,50))
    const state=f.rows.utils.getState(),writes=f.rows.utils.getWriteState()
    const emptyRequest=indexedDB.open(name),empty=await new Promise((yes,no)=>{emptyRequest.onsuccess=()=>yes(emptyRequest.result);emptyRequest.onerror=()=>no(emptyRequest.error)});const absent=empty.objectStoreNames.length===0;empty.close()
    let fenced=false;try{await erasureOld.write('A','resurrect','secret')}catch(e){fenced=e.code==='STORAGE_UNAVAILABLE'||e.code==='SCOPE_RETIRED'}
    return {state:state.status,storageUnavailable:!!writes.storageUnavailable,rows:f.rows.toArray.length,fenced,absent}
   }finally{await f.close()}
  },name)
  assert.equal(result.rows,1);assert.equal(result.fenced,true);assert.equal(result.absent,true)
  assert.ok(result.storageUnavailable||result.state==='stale')
  // Reopen the empty erased store and inspect every raw key: no previous user's rows or commands.
  const rawEmpty=await eraser.evaluate(async name=>{
   const a=await syncTest.indexedDbAdapter({name})
   try {
    if(await a.read('B','private')!==undefined || (await a.outbox('B',s=>s.entries)).length) return false
    const r=indexedDB.open(name),db=await new Promise((yes,no)=>{r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error)})
    try{return await new Promise((yes,no)=>{const tx=db.transaction(['scopes','outbox'],'readonly'),out=tx.objectStore('outbox').getAll(),rows=tx.objectStore('scopes').getAll();tx.oncomplete=()=>yes(out.result.length===0&&!JSON.stringify(rows.result).includes('previous-user'));tx.onabort=()=>no(tx.error)})}finally{db.close()}
   }finally{await a.close();await new Promise((yes,no)=>{const r=indexedDB.deleteDatabase(name);r.onsuccess=yes;r.onerror=()=>no(r.error)})}
  },name)
  assert.equal(rawEmpty,true);observations.push({protocol,method,receipt,...result,rawEmpty,cleanupFailures})
 }
 assert.deepEqual(errors,[]);saveEvidence('phase27e-protocol-erasure',observations);return true
 }finally{await peer.close();await eraser.close()}
}

export async function exclusiveErasureChecks({context,ready,saveEvidence}) {
 const peer=await context.newPage(),eraser=await context.newPage(),errors=[],observations=[]
 for(const p of [peer,eraser])p.on('pageerror',e=>errors.push(e.message))
 try {
  // The healthy commit occurs while the exclusive request is blocked by the peer.
  for(const compatible of [true,false]) {
   await ready(peer);await ready(eraser)
   const name='exclusive-erasure-'+crypto.randomUUID()
   await peer.evaluate(async({name,compatible})=>{
    globalThis.owner=await syncTest.indexedDbAdapter({name})
    await owner.write('B','private','previous-user')
    await owner.outbox('B',s=>s.entries.push({id:'unsent',name:'x:w',args:'{"private":true}',fingerprint:'f',createdAt:1}))
    const r=indexedDB.open(name,compatible?3:7);r.onupgradeneeded=()=>r.result.createObjectStore('future-private');globalThis.blocker=await new Promise((yes,no)=>{r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error)})
    const t=blocker.transaction('scopes','readwrite');t.objectStore('scopes').put(999,['storage-protocol']);await new Promise((yes,no)=>{t.oncomplete=yes;t.onabort=()=>no(t.error)})
    // Deliberately keep this raw connection open on versionchange.
   },{name,compatible})
   const pending=await eraser.evaluate(async name=>{
    try{await syncTest.eraseIndexedDbStorage({name,operationTimeoutMs:50});return {unexpected:true}}
    catch(e){globalThis.erasureCompletion=e.completion;return {code:e.code,completion:!!e.completion}}
   },name)
   assert.deepEqual(pending,{code:'STORAGE_ERASURE_PENDING',completion:true})
   await peer.evaluate(async compatible=>{
    if(compatible){const t=blocker.transaction('scopes','readwrite');t.objectStore('scopes').put(1,['storage-protocol']);t.objectStore('scopes').put('fresh-compatible',['probe']);await new Promise((yes,no)=>{t.oncomplete=yes;t.onabort=()=>no(t.error)})}
    blocker.close()
   },compatible)
   const outcome=await eraser.evaluate(async name=>{
    const receipt=await erasureCompletion
    const r=indexedDB.open(name),db=await new Promise((yes,no)=>{r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error)})
    try{
     if(!db.objectStoreNames.length)return {receipt,empty:true,version:db.version}
     const t=db.transaction('scopes'),p=t.objectStore('scopes').get(['probe']);await new Promise((yes,no)=>{t.oncomplete=yes;t.onabort=()=>no(t.error)});return {empty:false,probe:p.result,version:db.version}
    }finally{db.close()}
   },name)
   if(compatible){assert.equal(outcome.empty,false);assert.equal(outcome.probe,'fresh-compatible');assert.equal(outcome.version,3)}
   else {assert.equal(outcome.empty,true);assert.equal(outcome.receipt.code,'STORAGE_ERASED');assert.ok(outcome.version>3)}
   const restored=await eraser.evaluate(async({name,compatible})=>{const a=await syncTest.indexedDbAdapter({name});try{if(!compatible&&(await a.read('B','private')!==undefined||(await a.outbox('B',s=>s.entries)).length))return false;await a.write('C','new','works');return await a.read('C','new')==='works'}finally{await a.close()}},{name,compatible})
   assert.equal(restored,true)
   await peer.evaluate(async()=>{await owner.close()})
   observations.push({compatible,pending,outcome,restored})
  }
  // Competing erasers can open at the same requested version without an upgrade.
  for(const protocol of [1,999]) {
   await ready(eraser)
   observations.push(await eraser.evaluate(async protocol=>{
    const name='competing-erasure-'+crypto.randomUUID(),a=await syncTest.indexedDbAdapter({name})
    await a.write('B','private','rival-data');await a.outbox('B',s=>s.entries.push({id:'unsent',name:'x:w',args:'{}',fingerprint:'f',createdAt:1}))
    const original=indexedDB.open.bind(indexedDB),probe=original(name),peer=await new Promise((yes,no)=>{probe.onsuccess=()=>yes(probe.result);probe.onerror=()=>no(probe.error)})
    peer.onversionchange=()=>peer.close()
    const tx=peer.transaction('scopes','readwrite');tx.objectStore('scopes').put(999,['storage-protocol']);await new Promise((yes,no)=>{tx.oncomplete=yes;tx.onabort=()=>no(tx.error)})
    let competed=false
    indexedDB.open=(name,version)=>{
     if(version===4&&!competed){competed=true;const rival=original(name,4);rival.onupgradeneeded=()=>rival.transaction.objectStore('scopes').put(protocol,['storage-protocol']);rival.onsuccess=()=>rival.result.close()}
     return original(name,version)
    }
    try{
     const receipt=await syncTest.eraseIndexedDbStorage({name}),request=original(name),db=await new Promise((yes,no)=>{request.onsuccess=()=>yes(request.result);request.onerror=()=>no(request.error)})
     try{
      if(!competed)throw Error('competing upgrade was not exercised')
      if(protocol===999){if(receipt?.code!=='STORAGE_ERASED'||db.objectStoreNames.length||db.version!==5)throw Error('false erasure receipt')}
      else{if(receipt!==undefined||db.version!==4)throw Error('compatible upgrade changed');const t=db.transaction(['scopes','outbox']),rows=t.objectStore('scopes').getAll(),queue=t.objectStore('outbox').getAll();await new Promise((yes,no)=>{t.oncomplete=yes;t.onabort=()=>no(t.error)});if(!JSON.stringify(rows.result).includes('rival-data')||!JSON.stringify(queue.result).includes('unsent'))throw Error('compatible data lost')}
      return {protocol,competed,receipt,stores:db.objectStoreNames.length,version:db.version}
     }finally{db.close()}
    }finally{indexedDB.open=original;peer.close();await a.close()}
   },protocol))
  }
  // Review48's internal callers must leave another user's snapshot and command alone.
  for(const mode of ['recovery','conformance']) {
   await ready(eraser)
   observations.push(await eraser.evaluate(async mode=>{
    const name='internal-erasure-'+crypto.randomUUID(),a=await syncTest.indexedDbAdapter({name})
    await a.write('B','private','saved-B');await a.outbox('B',s=>s.entries.push({id:'unsent',name:'x:w',args:'{}',fingerprint:'f',createdAt:1}));await a.mark('A',null)
    const r=indexedDB.open(name),raw=await new Promise((yes,no)=>{r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error)})
    const marker=async value=>{const t=raw.transaction('scopes','readwrite');t.objectStore('scopes').put(value,['storage-protocol']);await new Promise((yes,no)=>{t.oncomplete=yes;t.onabort=()=>no(t.error)})}
    let code
    try {
     if(mode==='conformance'){await marker(999);await syncTest.checkPersistence(a)}
     else{const wrapper={...a,pending:async scope=>{const result=await a.pending(scope);await marker(999);return result}};await syncTest.retainedStore(wrapper,'A',{},Date.now,()=>{}).read('anything')}
    }catch(e){code=e.code}
    await marker(1)
    const saved=await a.read('B','private'),queued=await a.outbox('B',s=>s.entries)
    raw.close();await a.close()
    if(code!=='STORAGE_UNAVAILABLE'||saved!=='saved-B'||queued.length!==1||queued[0].id!=='unsent')throw Error('internal cleanup destroyed unrelated data')
    return {mode,code,saved,queued:queued.length}
   },mode))
  }
  assert.deepEqual(errors,[]);saveEvidence('phase27f-exclusive-erasure',observations);return true
 }finally{await peer.close();await eraser.close()}
}
