/* oxlint-disable anti-slop/no-shape-in-symbol-names -- The frozen benchmark protocol names its array/single/paginated matrix dimension shape. */
// Native SDK + real IndexedDB. Gates delay delivery, never manufacture persisted bytes.
export function savedLazyBrowser(api, options) {
	const {React,createRoot,ConvexReactClient,ConvexProviderWithAuth,useQuery,useConvexAuth,
		makeFunctionReference,getFunctionName,useLiveQuery,createKit,KitScope,indexedDbAdapter,openedScopeRegistry}=api
	const {shape,scenario,seed,name}=options
	const trace=[],frames=[],errors=[],unhandled=[]
	const mark=(type,detail={})=>{trace.push({type,at:performance.now(),...detail})}
	addEventListener('unhandledrejection',event=>{unhandled.push(String(event.reason))})
	const deferred=()=>{let release;const promise=new Promise(resolve=>{release=resolve});return {promise,release}}
	const readGate=deferred()
	const path={array:'finance:listAccounts',single:'sales:getSetup',paginated:'notifications:feed'}[shape]
	const ref=makeFunctionReference(path),viewerRef=makeFunctionReference('tasks:viewer')
	const active=new Map(),issued=new Map()
	let socket,scheduled=false,querySet=0,identity=0,tick=0,answerId=0,currentTask=null,scope='sessionA',setSession,closed=false
	let version={querySet:0,identity:0,ts:'AAAAAAAAAAA='}
	let opening,phase=seed?'seed':'probe',allowAnswer=seed,empty=scenario==='live-empty'
	const names=()=>collection.toArray.map(row=>row.name)
	const state=()=>({status:collection.utils.getState().status,hasMore:collection.utils.getState().hasMore})
	const checkpoint=label=>{const value={label,rows:names(),...state(),frame:frames.at(-1),engineReleased:!!globalThis.savedEngineReleased};mark('checkpoint',value);return value}
	const valueFor=(mod,label)=>{
		if(mod.udfPath==='tasks:viewer')return {userId:'viewerA'}
		const rows=empty&&!seed?[]:[{_id:'row',notificationId:'row',name:label}]
		return shape==='single'?(rows[0]??null):shape==='paginated'?{page:rows,isDone:empty&&!seed,continueCursor:seed?'saved-next':'current-next'}:rows
	}
	function answer(includeConsumed=allowAnswer,label=seed?'Saved row':'Current row'){
		if(!socket||socket.readyState!==1)return
		const task=++answerId;currentTask=task
		const next={querySet,identity,ts:btoa(String.fromCharCode(++tick&255,0,0,0,0,0,0,0))}
		const answered=[...active].filter(([,mod])=>mod.udfPath==='tasks:viewer'||includeConsumed)
		const modifications=answered.map(([queryId,mod])=>({type:'QueryUpdated',queryId,value:valueFor(mod,label),logLines:[],journal:null}))
		mark('SDK:answer',{task,includeConsumed,label,identity,queries:answered.map(([queryId,mod])=>({queryId,path:mod.udfPath,args:mod.args})),scope})
		socket.onmessage?.({data:JSON.stringify({type:'Transition',startVersion:version,endVersion:next,modifications})})
		version=next
		queueMicrotask(()=>queueMicrotask(()=>{const consumed=[...active.values()].find(mod=>mod.udfPath===path);mark('SDK:taskCheckpoint',{task,rows:names(),...state(),sdk:consumed?client.watchQuery(ref,consumed.args[0]).localQueryResult():undefined});if(currentTask===task)currentTask=null}))
		return task
	}
	class Socket{
		readyState=0
		constructor(){socket=this;queueMicrotask(()=>{this.readyState=1;this.onopen?.()})}
		send(raw){const message=JSON.parse(raw);mark('wire',{message:{...message,value:undefined},forced:issued.get(message.value)})
			if(message.type==='Authenticate')identity=message.baseVersion+1
			else if(message.type==='ModifyQuerySet'){querySet=message.newVersion;for(const mod of message.modifications){if(mod.type==='Add')active.set(mod.queryId,mod);else active.delete(mod.queryId)}}
			else return
			if(!scheduled){scheduled=true;queueMicrotask(()=>{scheduled=false;answer()})}
		}
		close(){this.readyState=3;queueMicrotask(()=>this.onclose?.({code:1000,reason:''}))}
	}
	const client=new ConvexReactClient('https://saved-proof.convex.cloud',{expectAuth:true,webSocketConstructor:Socket,logger:false,unsavedChangesWarning:false})
	const watchQuery=client.watchQuery.bind(client)
	client.watchQuery=(query,args,opts)=>{
		const watch=watchQuery(query,args,opts),onUpdate=watch.onUpdate.bind(watch)
		const queryPath=getFunctionName(query)
		watch.onUpdate=callback=>{mark('watch:subscribe',{path:queryPath,args});const stop=onUpdate(()=>{mark('watch:callback',{path:queryPath,args,task:currentTask});callback()});return()=>{mark('watch:unsubscribe',{path:queryPath,args});stop()}}
		return watch
	}
	const instrument=driver=>new Proxy(driver,{get(target,key){
		const method=target[key]
		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Instrument the known persistence interface, including optional methods.
		if(typeof method!=='function')return method
		return(...args)=>{
			mark('adapter:start',{method:String(key),scope:args[0],key:args[1],expectedGeneration:args[2],phase})
			if(key==='unmark')return (async()=>{
				const [versions,pending]=await Promise.all([target.markerVersions(args[0]),target.pending(args[0])])
				mark('unmark:before',{scope:args[0],key:args[1],expectedGeneration:args[2],versions,pending,engineReleased:!!globalThis.savedEngineReleased,phase})
				const value=await method.apply(target,args)
				mark('adapter:end',{method:String(key),phase});return value
			})()
			const result=method.apply(target,args)
			if(key==='withScopeEpoch')return instrument(result)
			if(result?.then)return result.then(async value=>{
				if(key==='read'){
					mark('read:physical',{present:value!==undefined,scope:args[0],key:args[1],phase})
					if(!seed&&scenario!=='saved-first'){mark('read:held');await readGate.promise}
				}
				const detail={method:String(key),phase}
				if(['pending','markerVersions'].includes(key))detail.value=value
				mark('adapter:end',detail);return value
			})
			mark('adapter:end',{method:String(key),phase});return result
		}
	}})
	const raw=Promise.resolve(indexedDbAdapter({name})).then(instrument)
	const device=openedScopeRegistry({deployment:client.url,adapter:raw})
	const kit=createKit({client,adapter:device.adapter,scope:null,serverLedger:true,beforeScope:async(next,{confirmed})=>{
		mark('prep:start',{scope:next,confirmed})
		if(confirmed){const receipt=await device.purgeOtherScopes({keep:next});mark('registry:purge',{receipt});if(receipt.superseded.length)throw Error('Scope superseded');await device.activate(next);mark('registry:activate',{scope:next})}
		mark('prep:end',{scope:next,confirmed})
	}})
	const declaration={id:'consumed',query:ref}
	if(shape==='paginated'){declaration.pageSize=20;declaration.getKey=row=>row.notificationId}
	const collection=kit.collection(declaration)
	// Public TanStack config identity changes when this pinned engine adopts the shell.
	// This is implementation-coupled evidence, not a production instrumentation seam.
	const initialSync=collection.config.sync
	const setScope=kit.setScope.bind(kit)
	let scopeInvocation=0
	kit.setScope=next=>{
		const invocation=++scopeInvocation
		mark('scope:request',{invocation,target:next})
		const operation=setScope(next)
		void operation.then(()=>mark('scope:complete',{invocation,target:next,engineHydrated:collection.config.sync!==initialSync,engineReleased:!!globalThis.savedEngineReleased}),error=>mark('scope:error',{invocation,target:next,message:String(error)}))
		return operation
	}
	const token=async({forceRefreshToken})=>{
		mark('token',{forced:forceRefreshToken})
		if(!seed&&scenario==='anonymous')return null
		const result=`e30.${btoa(JSON.stringify({iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600,forced:forceRefreshToken}))}.signature`
		issued.set(result,forceRefreshToken);return result
	}
	// Anonymous probe models a believed session whose token service returns null;
	// the SDK performs its own cached/forced null-token fallback before sending queries.
	const useAuth=()=>({isLoading:false,isAuthenticated:true,fetchAccessToken:token})
	const h=React.createElement
	function Scope(){
		const [session,update]=React.useState(()=>{opening=kit.setScope('sessionA');void opening.catch(error=>errors.push(String(error)));return 'sessionA'})
		setSession=update
		const viewer=useQuery(viewerRef,{}),auth=useConvexAuth()
		React.useLayoutEffect(()=>{mark('viewer:commit',{confirmed:viewer?.userId==='viewerA',authenticated:auth.isAuthenticated})})
		return h(KitScope,{kit,scope:session,identity:client.url+'|viewerA',onError:error=>errors.push(String(error))})
	}
	function Screen(){
		const local=useLiveQuery(q=>q.from({row:collection}))
		const current=React.useSyncExternalStore(collection.utils.subscribeState,collection.utils.getState)
		React.useLayoutEffect(()=>{const frame={rows:(local.data??[]).map(row=>row.name),status:current.status,hasMore:current.hasMore};frames.push(frame);mark('frame',frame)})
		React.useLayoutEffect(()=>{const sub=collection.subscribeChanges(()=>mark('publication',{rows:names(),...state()}));return()=>sub.unsubscribe()},[])
		return h('main',null,(local.data??[]).map(row=>row.name).join(','))
	}
	const root=createRoot(document.getElementById('root'))
	root.render(h(ConvexProviderWithAuth,{client,useAuth},h(Scope),h(Screen)))
	globalThis.savedProof={trace,frames,errors,unhandled,checkpoint,hydrated:()=>collection.config.sync!==initialSync,peek:()=>({rows:names(),...state(),frame:frames.at(-1)}),
		answer:(label)=>{allowAnswer=true;return answer(true,label)},
		releaseRead:()=>{mark('read:release');readGate.release()},
		switchScope:()=>{allowAnswer=false;scope='sessionB';mark('scope:switch',{scope});void kit.setScope(scope).catch(error=>errors.push(String(error)));setSession(scope)},
		async settle(){await opening;await collection.utils.awaitSync()},
		async seedDone(){await opening;await collection.utils.awaitSync();mark('seed:flushed');return {rows:names(),...state()}},
		async loadMore(){await collection.loadMore()},
		async close(){if(closed)return;closed=true;phase='cleanup';readGate.release();root.unmount();await kit.close();device.close();await(await raw).close();await client.close()},
	}
}
