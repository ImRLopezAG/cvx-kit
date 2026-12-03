/* oxlint-disable anti-slop/no-shape-in-symbol-names -- The frozen benchmark protocol names its array/single/paginated matrix dimension shape. */
// Accord router-context startup recipe, using the native SDK against a controlled peer.
export async function accordBrowser(api, options) {
	const {React, createRoot, ConvexReactClient, ConvexProviderWithAuth, useConvexAuth,
		useQuery, usePaginatedQuery, makeFunctionReference, useLiveQuery, createKit,
		openedScopeRegistry, indexedDbAdapter, KitScope} = api
	const {mode, rtt, name, shape, cleanup, seed} = options
	const notesRender = options.notesRender ?? 'off'
	const registry = options.registry !== false
	const held = !seed && (options.held || options.holdEngine)
	const privacyHeld = held && mode === 'kit'
	const trace = globalThis.startupTrace
	const mark = (type, detail = {}) => {trace.push({at:performance.now(),type,...detail})}
	const pause = ms => new Promise(resolve => setTimeout(resolve,ms))
	const later = (fn, ms=rtt) => ms ? setTimeout(fn,ms) : queueMicrotask(fn)
	const path = notesRender !== 'off' ? 'notes:list' : {array:'finance:listAccounts',single:'sales:getSetup',paginated:'notifications:feed'}[shape]
	const ref = makeFunctionReference(path), viewerRef = makeFunctionReference('tasks:viewer'), sentinelRef = makeFunctionReference('tasks:sentinel'), parentRef = makeFunctionReference('records:current')
	const rows = [{_id:'row',notificationId:'row',name:seed?'Saved row':'Current row'}]
	const active = new Map(), issued = new Map(), frames = [], errors = [], publications = []
	let socket, scheduled=false, querySet=0, identity=0, tick=0, task=0, sourceTask=null, collection, kit, raw, device, opening
	let version={querySet:0,identity:0,ts:'AAAAAAAAAAA='}
	let releaseEpoch
	const epochGate = new Promise(resolve => {releaseEpoch=resolve})
	let answeredCurrent = false, pendingAnswer = false, publicationReleased = false
	let releaseRead
	const readGate = new Promise(resolve => {releaseRead=resolve})
	let releaseConfirmed
	const confirmedGate = new Promise(resolve => { releaseConfirmed=resolve })
	const probe = () => collection ? collection.toArray.map(row=>row.name) : []
	const snapshot = type => mark(type,{rows:probe(),status:collection?.utils.getState().status,canDeliver:collection?.utils.getWriteState().canDeliver,task:sourceTask})
	globalThis.accordCheckpoint = () => {snapshot('heldCheckpoint');releaseEpoch();releaseRead();globalThis.accordReleaseEngine=true;mark('privacyGate:release')}
	globalThis.accordFinishCheckpoint = () => {snapshot('publicationCheckpoint');publicationReleased=true;releaseConfirmed();if(pendingAnswer)answer()}
	function answer() {
		if (socket.readyState===3) return
		if(privacyHeld && answeredCurrent && !publicationReleased){pendingAnswer=true;mark('SDK:answer:held');return}
		const next={querySet,identity,ts:btoa(String.fromCharCode(++tick&255,0,0,0,0,0,0,0))}
		const modifications=[...active].map(([queryId,m])=>({type:'QueryUpdated',queryId,logLines:[],journal:null,
			value:m.udfPath==='records:current'?{recordId:'recordA'}:m.udfPath==='tasks:viewer'?{userId:'viewerA',permissions:['read'],departments:[]}:m.udfPath==='tasks:sentinel'?{ok:true}:m.udfPath==='sales:getSetup'?rows[0]:m.udfPath==='finance:listAccounts'?rows:{page:rows,isDone:true,continueCursor:'done'}}))
		sourceTask=++task
		mark('SDK:answer:start',{task:sourceTask,paths:[...active.values()].map(m=>m.udfPath),current:!seed})
		socket.onmessage?.({data:JSON.stringify({type:'Transition',startVersion:version,endVersion:next,modifications})})
		snapshot('SDK:answer:syncExit')
		const answerTask=sourceTask
		queueMicrotask(()=>queueMicrotask(()=>{
			const consumed=[...active.values()].find(mod=>mod.udfPath===path)
			const sdkValue=consumed?client.watchQuery(ref,consumed.args[0]).localQueryResult():undefined
			const sdkRows=shape==='single'?(sdkValue?[sdkValue]:[]):shape==='paginated'?(sdkValue?.page??[]):sdkValue??[]
			mark('SDK:answer:taskCheckpoint',{task:answerTask,rows:probe(),sdkRows:sdkRows.map(row=>row.name),status:collection?.utils.getState().status})
			if(sourceTask===answerTask)sourceTask=null
		}))
		version=next
		globalThis.accordAnswered=true
		if(identity>=(options.warmViewer?3:2) && [...active.values()].some(m=>m.udfPath===path)){answeredCurrent=true;globalThis.accordCurrentReady=true}
	}
	class Socket {
		readyState=0
		constructor(){socket=this;mark('SocketCreated');later(()=>{this.readyState=1;mark('SocketOpen');this.onopen?.()},rtt/2)}
		send(rawMessage){
			const message=JSON.parse(rawMessage)
			mark(message.type,{forceRefreshToken:message.type==='Authenticate'?issued.get(message.value):undefined,
				mods:message.modifications?.map(({type,queryId,udfPath,args})=>({type,queryId,path:udfPath,args})),baseVersion:message.baseVersion,newVersion:message.newVersion})
			if(message.type==='Authenticate') identity=message.baseVersion+1
			else if(message.type==='ModifyQuerySet') {querySet=message.newVersion;for(const mod of message.modifications) {if(mod.type==='Add')active.set(mod.queryId,mod);else active.delete(mod.queryId)}}
			else return
			if(!scheduled){scheduled=true;later(()=>{scheduled=false;answer()})}
		}
		close(){this.readyState=3;queueMicrotask(()=>this.onclose?.({code:1000,reason:''}))}
	}
	mark('clientStart')
	const client=new ConvexReactClient('https://startup.convex.cloud',{expectAuth:true,webSocketConstructor:Socket,logger:false,unsavedChangesWarning:false})
	// Instrument the native watch without replacing subscriptions or SDK values.
	const nativeWatch=client.watchQuery.bind(client)
	client.watchQuery=(query,args,opts)=>{
		const watch=nativeWatch(query,args,opts), nativeUpdate=watch.onUpdate.bind(watch)
		watch.onUpdate=callback=>nativeUpdate(()=>{mark('SDK:watch:callback',{task:sourceTask});callback()})
		return watch
	}
	mark('clientEnd')
	if(options.warmViewer){
		client.setAuth(async()=>`e30.${btoa(JSON.stringify({iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600}))}.signature`,()=>{})
		const watch=client.watchQuery(viewerRef,{})
		await new Promise(resolve=>{const off=watch.onUpdate(()=>{if(watch.localQueryResult()){off();resolve()}})})
		mark('warmViewer:confirmed')
	}
	if(createKit){
		const instrument=driver=>new Proxy(driver,{get(target,key){
			const value=target[key]
			if(key==='scopeRegistry'&&value)return instrument(value)
			// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Instrument methods of the known persistence contract.
			if(typeof value!=='function')return value
			return(...args)=>{
				mark('IDB:'+String(key)+':start')
				const result=value.apply(target,args)
				if(key==='withScopeEpoch')return instrument(result)
				if(result?.then)return result.then(async value=>{
					if((key==='scopeEpoch'||key==='epoch')&&privacyHeld){mark('privacyEpoch:held');globalThis.accordEpochHeld=true;await epochGate;mark('privacyEpoch:passed')}
					if(key==='read'&&held&&!seed){mark('IDB:read:held');await readGate}
					mark('IDB:'+String(key)+':end');return value
				})
				mark('IDB:'+String(key)+':end');return result
			}
		}})
		raw=indexedDbAdapter({name}).then(instrument)
		device=registry?openedScopeRegistry({deployment:client.url,adapter:raw}):undefined
		const adapter=device?device.adapter.then(adapter=>{
			// Preserve the registered adapter identity used by the shared lifetime checker.
			const scopeEpoch=adapter.scopeEpoch.bind(adapter)
			adapter.scopeEpoch=scope=>{
				mark('lifetimeOpen:start',{scope})
				return scopeEpoch(scope).then(epoch=>{mark('lifetimeOpen:end',{scope,epoch});return epoch},error=>{mark('lifetimeOpen:error',{scope,message:String(error)});throw error})
			}
			return adapter
		}):raw
		mark('declarationsStart')
		kit=createKit({client,adapter,scope:null,serverLedger:true,beforeScope:async(scope,{confirmed})=>{
			mark('beforeScope:start',{confirmed,scope})
			if(confirmed && held && !seed){mark('beforeScope:held');globalThis.accordBeforeHeld=true;await confirmedGate}
			if(confirmed&&cleanup&&device){
				mark('registry:purge:start');const receipt=await device.purgeOtherScopes({keep:scope});mark('registry:purge:end',{receipt})
				if(receipt.superseded.length)throw Error('Another tab signed in')
				mark('registry:activate:start');await device.activate(scope);mark('registry:activate:end')
			}
			mark('beforeScope:end',{confirmed,scope})
		}})
		const declarations=[['accounts','finance:listAccounts',{}],['setup','sales:getSetup',{}],['needs-you','notifications:feed',{args:{tier:'needs-you'},pageSize:20,getKey:r=>r.notificationId}],['unread','notifications:feed',{args:{unreadOnly:true},pageSize:20,getKey:r=>r.notificationId}],['newest','notifications:feed',{pageSize:20,getKey:r=>r.notificationId}]]
		for(const[id,query,extra]of declarations){if(notesRender!=='off'&&id==='newest')continue;const declared=kit.collection({id,query:makeFunctionReference(query),...extra});if(id==={array:'accounts',single:'setup',paginated:'newest'}[shape])collection=declared}
		mark('declarationsEnd')
	}
	const fetchAccessToken=async({forceRefreshToken})=>{mark('tokenRequest',{forceRefreshToken});if(mode==='kit'&&options.holdEngine&&!seed&&!globalThis.accordEngineHeld)await new Promise(resolve=>{globalThis.accordEngineArrived=resolve});const token=`e30.${btoa(JSON.stringify({iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600,refresh:forceRefreshToken}))}.signature`;issued.set(token,forceRefreshToken);return token}
	const useAuth=()=>({isLoading:false,isAuthenticated:true,fetchAccessToken})
	const h=React.createElement
	const NotesContext=notesRender!=='off'?React.createContext(null):null
	function Scope(){
		React.useState(()=>{if(kit){mark('scopeStart');opening=kit.setScope('sessionA').then(()=>mark('scopeEnd')).catch(error=>errors.push(error.message))}})
		const viewer=useQuery(viewerRef,{}), auth=useConvexAuth()
		const confirmed=viewer?.userId==='viewerA'?'sessionA':null
		React.useLayoutEffect(()=>mark('viewer:commit',{confirmed:!!confirmed,authenticated:auth.isAuthenticated}))
		return kit?h(KitScope,{kit,scope:confirmed??'sessionA',identity:client.url+'|viewerA',onError:error=>errors.push(String(error))}):null
	}
	function Parent(){
		const record = useQuery(parentRef, notesRender==='query-parent'?{}:'skip')
		const recordId = notesRender==='query-parent'?record?.recordId:'recordA'
		if(!recordId)return null
		mark('notes:parentReady',{recordId})
		return h(RenderedNotes,{recordId})
	}
	function RenderedNotes({recordId}){
		const contextKit=React.useContext(NotesContext)
		React.useMemo(()=>{
			if(mode==='kit'&&notesRender!=='off'){
				collection=contextKit.collection({id:`notes:${recordId}`,query:ref,args:{recordId},pageSize:20})
				mark('notes:collectionCreated',{recordId})
			}
			return collection
		},[contextKit,recordId])
		return h(Screen,{recordId})
	}
	function Screen({recordId}={}){
		useQuery(sentinelRef,{})
		const auth=useConvexAuth()
		const local=mode==='kit'?useLiveQuery(q=>q.from({row:collection})):null
		const plain=mode==='hooks'?(shape==='paginated'?usePaginatedQuery(ref,notesRender!=='off'?{recordId}:{}, {initialNumItems:20}).results:useQuery(ref,{})):null
		const state=mode==='kit'?React.useSyncExternalStore(collection.utils.subscribeState,collection.utils.getState):null
		const data=mode==='kit'?local.data??[]:shape==='single'?(plain?[plain]:[]):plain??[]
		React.useLayoutEffect(()=>{
			const frame={at:performance.now(),names:data.map(row=>row.name),count:data.length,status:state?.status,authenticated:auth.isAuthenticated}
			frames.push(frame);mark('rows:commit',frame)
		})
		React.useLayoutEffect(()=>{
			if(!collection)return
			const listener=collection.subscribeChanges(()=>{const item={at:performance.now(),names:probe(),task:sourceTask,status:collection.utils.getState().status};publications.push(item);mark('collection:publication',item)})
			return()=>listener.unsubscribe()
		},[])
		return h('main',null,data.map(row=>row.name).join(',')||'pending')
	}
	const root=createRoot(document.getElementById('root'));mark('renderStart')
	root.render(h(ConvexProviderWithAuth,{client,useAuth},h(Scope),notesRender!=='off'?h(NotesContext.Provider,{value:kit},h(Parent)):h(Screen)))
	const deadline=performance.now()+10000
	while(!frames.some(frame=>frame.names.includes(rows[0].name)&&(mode==='hooks'||frame.status==='live'))||trace.filter(t=>t.type==='Authenticate').length<2){
		if(performance.now()>deadline||errors.length)throw Error('Accord startup incomplete '+JSON.stringify({trace,frames,errors}))
		await pause(1)
	}
	await opening
	if(collection)await collection.utils.awaitSync()
	await pause(Math.max(20,rtt*2))
	const beforeCleanup=trace.length
	root.unmount();await pause(0);await kit?.close();device?.close();if(raw)await(await raw).close();await client.close()
	return{trace,frames,publications,errors,beforeCleanup,path}
}
