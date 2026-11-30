/* oxlint-disable anti-slop/no-unknown-parameters -- Native Convex payloads and transport rejections cross this boundary. */
import { makeFunctionReference, type DefaultFunctionArgs } from 'convex/server'
import { convexToJson, jsonToConvex, type Value } from 'convex/values'
import { outboxCharge, type OutboxSelection } from './outbox-records'
import type { SyncPersistence } from './persistence'
import type { SyncQueuedWrite, SyncFailedWrite, SyncOutboxState } from './outbox-state'

export type DeliveryWrite = SyncQueuedWrite & {
	collectionId: string
	targets: string[]
	delivery: 'queued' | 'sent'
	engine?: { clientId: string; seq: number }
}
export type UncertainWrite = Readonly<{
	id: string
	name: string
	args: DefaultFunctionArgs
	collectionId: string
}>
export type KitWriteState = Readonly<{
	online: boolean
	held: boolean
	pendingCount: number
	pending: readonly (UncertainWrite & {
		status: 'saving' | 'queued' | 'sent' | 'confirming' | 'uncertain'
	})[]
	failed: readonly SyncFailedWrite[]
	error?: unknown
}>
export type DeliveryDefinition = {
	targets: Set<string>
	activate(
		args: DefaultFunctionArgs,
		localId: string,
		answer: () => Promise<Value>,
		retry: (error: unknown) => Promise<void>,
	): Promise<Value>
	landed(entry: DeliveryWrite): Promise<boolean | undefined>
	confirmed(entry: DeliveryWrite, result: Value): void
}
type RegistryItem = {
	entry: DeliveryWrite
	reply: ReturnType<typeof deferred<Value>>
	answer: ReturnType<typeof deferred<Value>>
	presentation: Promise<Value>
	owner: 'saving' | 'queue' | 'send' | 'confirmation'
	sequence: number
}
export function deliveryQueue(config: {
	storage: SyncPersistence
	serverLedger?: boolean
	scope: string
	online(): boolean
	execute(
		ref: ReturnType<typeof makeFunctionReference<'mutation'>>,
		args: DefaultFunctionArgs,
	): Promise<Value>
	ledger<T>(action: () => Promise<T>): Promise<T>
	onUncertain?(
		write: UncertainWrite,
	): void | 'retry' | 'discard' | Promise<void | 'retry' | 'discard'>
	maxEntries?: number
	maxBytes?: number
	retryMs?: number
}) {
	const definitions = new Map<string, DeliveryDefinition>(),
		items = new Map<string, RegistryItem>()
	const uncertain = new Set<string>(),
		listeners = new Set<() => void>(),
		fresh = new Set<string>()
	const wakeups = new Set<() => void>()
	let cached: SyncOutboxState = { entries: [], failed: [], held: false },
		saving = Promise.resolve(),
		running: Promise<void> | undefined,
		closed = false,
		requested = false,
		held = false,
		error: unknown,
		sequence = 0
	let timer: ReturnType<typeof setTimeout> | undefined,
		attempt = 0,
		snapshot: KitWriteState | undefined,
		snapshotKey = '',
		snapshotError: unknown
	const calls = new Map<string, Promise<Value>>()
	const owner = crypto.randomUUID()
	function notify() {
		for (const listener of listeners) listener()
		for (const wake of wakeups) wake()
		wakeups.clear()
	}
	function transact<T>(
		change: (state: SyncOutboxState) => T,
		select?: OutboxSelection,
	): Promise<T> {
		const next = config.ledger(() =>
			saving.then(async () => {
				if (!config.storage.outbox)
					throw new Error('The adapter must support atomic outbox records')
				const answer = await config.storage.outbox(
					config.scope,
					(state) => ({ value: change(state), state }),
					select,
				)
				if (!select) cached = answer.state
				else {
					const touched = new Set([
						...(select.ids ?? []),
						...answer.state.entries.map((e) => e.id),
						...answer.state.failed.map((e) => e.id),
					])
					cached.entries = [
						...cached.entries.filter((e) => !touched.has(e.id)),
						...answer.state.entries,
					]
					cached.failed = [
						...cached.failed.filter((e) => !touched.has(e.id)),
						...answer.state.failed,
					]
					cached.held = answer.state.held
				}
				error = undefined
				notify()
				return answer.value
			}),
		)
		saving = next.then(
			() => {},
			(cause) => {
				error = cause
				notify()
			},
		)
		return next
	}
	function schedule() {
		if (timer || closed) return
		timer = setTimeout(
			() => {
				timer = undefined
				void drain().catch(() => {})
			},
			Math.min(30000, (config.retryMs ?? 250) * 2 ** Math.min(attempt++, 7)),
		)
		timer.unref?.()
	}
	function finish(item: RegistryItem, outcome: { result: Value } | { error: unknown }) {
		if (items.get(item.entry.id) !== item) return
		items.delete(item.entry.id)
		calls.delete(item.entry.id)
		if ('error' in outcome) {
			item.answer.reject(outcome.error)
			item.reply.reject(outcome.error)
		} else item.reply.resolve(outcome.result)
		notify()
	}
	function activate(entry: DeliveryWrite) {
		const previous = items.get(entry.id)
		if (previous) return previous
		const definition = definitions.get(entry.fingerprint)
		if (!definition) return
		const item: RegistryItem = {
			entry,
			reply: deferred<Value>(),
			answer: deferred<Value>(),
			presentation: Promise.resolve(null),
			owner: 'queue',
			sequence: ++sequence,
		}
		items.set(entry.id, item)
		item.presentation = definition.activate(
			decodeArgs(entry.args),
			entry.clientKey!,
			() => item.answer.promise,
			async () => {
				await new Promise<void>((resolve, reject) => {
					if (closed) {
						reject(new Error('Collection is closed'))
						return
					}
					const handle = setTimeout(resolve, config.retryMs ?? 250)
					handle.unref?.()
				})
				if (closed) throw new Error('Collection is closed')
			},
		)
		void item.presentation.catch(() => {})
		return item
	}
	let loaded = false
	function load() {
		return transact(state => {
			if (config.serverLedger && !state.engine) state.engine = {clientId:crypto.randomUUID(),next:1}
			return state.entries
		}).then(entries => {
			for (const raw of entries) if (isDelivery(raw)) fresh.add(raw.id)
			loaded = true
		})
	}
	let ready = load()
	void ready.catch(() => {})
	function publicWrite(entry: DeliveryWrite): UncertainWrite {
		return {
			id: entry.id,
			name: entry.name,
			args: decodeArgs(entry.args),
			collectionId: entry.collectionId,
		}
	}
	async function reject(entry: DeliveryWrite, cause: unknown) {
		await transact(
			(state) => {
				state.entries = state.entries.filter((e) => e.id !== entry.id)
				state.failed.push({
					id: entry.id,
					name: entry.name,
					args: entry.originalArgs ?? entry.args,
					createdAt: entry.createdAt,
					message: String(cause instanceof Error ? cause.message : cause),
				})
			},
			{ ids: [entry.id] },
		)
		uncertain.delete(entry.id)
		const item = items.get(entry.id)
		if (item) finish(item, { error: cause })
	}
	async function decide(id: string, retry: boolean) {
		await transact(
			(state) => {
				const entry = state.entries.find((e) => e.id === id)
				if (!entry) return
				if (retry && isDelivery(entry)) {
					entry.delivery = 'queued'
					delete entry.owner
					delete entry.leaseUntil
				} else state.entries = state.entries.filter((e) => e.id !== id)
			},
			{ ids: [id] },
		)
		fresh.delete(id)
		uncertain.delete(id)
		const item = items.get(id)
		if (!retry && item) {
			item.answer.resolve(null)
			finish(item, { result: null })
		}
		notify()
		void drain().catch(() => {})
	}
	async function run() {
		await ready
		await saving
		if (closed || held || !config.online()) return
		await transact((state) => state.entries)
		const blocked = new Set<string>()
		for (const raw of cached.entries.slice()) {
			if (!isDelivery(raw)) continue
			const entry = raw,
				definition = definitions.get(entry.fingerprint)
			if (!definition || entry.targets.some((target) => blocked.has(target))) {
				if (config.serverLedger || entry.engine) { schedule(); break }
				for (const target of entry.targets) blocked.add(target)
				continue
			}
			if (closed || held || cached.held || !config.online()) return
			const claim = await transact(
				(state) => {
					const candidate = state.entries.find((e) => e.id === entry.id)
					if (!candidate || state.held) return false
					if (
						candidate.owner &&
						candidate.owner !== owner &&
						(candidate.leaseUntil ?? 0) > Date.now()
					)
						return false
					candidate.owner = owner
					candidate.leaseUntil = Date.now() + 30000
					return true
				},
				{ ids: [entry.id] },
			)
			if (!claim || closed || held || cached.held) {
				if (!closed && !held && !cached.held) schedule()
				if (config.serverLedger || entry.engine) break
				for (const target of entry.targets) blocked.add(target)
				continue
			}
			if (!entry.engine && entry.delivery === 'sent' && fresh.has(entry.id)) {
				let landed: boolean | undefined
				try {
					landed = await definition.landed(entry)
				} catch (cause) {
					error = cause
					schedule()
					throw cause
				}
				if (closed || held || cached.held) return
				if (landed === undefined) {
					for (const target of entry.targets) blocked.add(target)
					if (!uncertain.has(entry.id)) {
						uncertain.add(entry.id)
						notify()
						const decision = await config.onUncertain?.(publicWrite(entry))
						if (decision === 'retry' || decision === 'discard')
							await decide(entry.id, decision === 'retry')
						if (decision === 'retry') schedule()
					}
					continue
				}
				if (landed) {
					await transact(
						(state) => {
							state.entries = state.entries.filter((e) => e.id !== entry.id)
						},
						{ ids: [entry.id] },
					)
					fresh.delete(entry.id)
					const item = items.get(entry.id)
					if (item) {
						item.answer.resolve(null)
						finish(item, { result: null })
					}
					continue
				}
				await transact(
					(state) => {
						const row = state.entries.find((e) => e.id === entry.id)
						if (row && isDelivery(row)) row.delivery = 'queued'
					},
					{ ids: [entry.id] },
				)
				fresh.delete(entry.id)
			}
			if (uncertain.has(entry.id)) {
				for (const target of entry.targets) blocked.add(target)
				continue
			}
			const item = activate(entry)
			if (!item) continue
			// Persist intent before handing the native call to Convex. A crash in this gap is conservatively ambiguous.
			await transact(
				(state) => {
					const row = state.entries.find((e) => e.id === entry.id)
					if (row && isDelivery(row)) row.delivery = 'sent'
				},
				{ ids: [entry.id] },
			)
			if (closed || held || cached.held) return
			item.owner = 'send'
			notify()
			let result: Value
			try {
				let call = calls.get(entry.id)
				if (!call) {
					call = config.execute(makeFunctionReference<'mutation'>(entry.name), entry.engine ? {...decodeArgs(entry.args), _sync: entry.engine} : decodeArgs(entry.args))
					calls.set(entry.id, call)
				}
				result = await call
			} catch (cause) {
				if (closed) return
				if (!config.online()) {
					error = cause
					uncertain.add(entry.id)
					notify()
					throw cause
				}
				await reject(entry, cause)
				continue
			}
			if (closed) return
			// Retry storage independently from the already settled native call. Never resend on ack failure.
			await transact(state => { state.entries = state.entries.filter(e => e.id !== entry.id) }, {ids:[entry.id]})
			definition.confirmed(entry, result)
			item.owner = 'confirmation'
			item.answer.resolve(result)
			item.reply.resolve(result)
			notify()
			void item.presentation.then(() => finish(item, {result}), cause => finish(item, {error:cause}))
			attempt = 0
		}
	}
	function drain() {
		if (running) {
			requested = true
			return running
		}
		if (closed) return Promise.resolve()
		requested = false
		running = run()
			.catch((cause) => {
				error = cause
				schedule()
				throw cause
			})
			.finally(() => {
				running = undefined
				notify()
				if (requested && !closed && !held && config.online()) void drain().catch(() => {})
			})
		void running.catch(() => {})
		return running
	}
	return {
		register(key: string, definition: DeliveryDefinition) {
			definitions.set(key, definition)
			void ready.then(() => drain()).catch(() => {})
		},
		enqueue(key: string, name: string, args: DefaultFunctionArgs) {
			if (closed) return Promise.reject(new Error('Collection is closed'))
			const definition = definitions.get(key)
			if (!definition) return Promise.reject(new Error('Mutation is not registered'))
			const id = crypto.randomUUID()
			const entry: DeliveryWrite = {
				id,
				name,
				args: encode(args),
				fingerprint: key,
				collectionId: key.split('\n')[0],
				targets: [...definition.targets],
				delivery: 'queued',
				createdAt: Date.now(),
				clientKey: 'sync:local:' + id,
			}
			const item = activate(entry)!
			item.owner = 'saving'
			// Prediction may declare explicit cross-collection targets synchronously during activation.
			entry.targets = [...definition.targets]
			void ready
				.then(() =>
					transact(
						(state) => {
							if (config.serverLedger) {
								if (!state.engine || !Number.isSafeInteger(state.engine.next)) throw new Error('Server ledger sequence exhausted')
								entry.engine = { clientId: state.engine.clientId, seq: state.engine.next++ }
							}
							if (state.held || held) throw new Error('Writes are held after refusal')
							if (
								(state.count ?? state.entries.length) >= (config.maxEntries ?? 1000) ||
								(state.bytes ?? 0) + outboxCharge(entry) > (config.maxBytes ?? 4000000)
							)
								throw new Error('Write queue bounds exceeded')
							state.entries.push(entry)
						},
						{ ids: [id] },
					),
				)
				.then(
					() => {
						item.owner = 'queue'
						void drain().catch(() => {})
					},
					(cause) => finish(item, { error: cause }),
				)
			notify()
			return item.reply.promise
		},
		async flush() {
			await ready
			await saving
			if (!config.online()) return
			await drain()
			while (running && config.online() && !held && !cached.held) await running
			await saving
			if (config.online() && !held && !cached.held)
				await Promise.all(
					[...items.values()]
						.filter((item) => item.owner === 'confirmation')
						.map((item) => item.presentation),
				)
			if (error !== undefined) throw error
		},
		changed() {
			if (timer) clearTimeout(timer)
			timer = undefined
			notify()
			void drain().catch(() => {})
		},
		async retry() {
			if (!loaded) ready = load()
			await ready
			await transact((state) => state.entries)
			await drain()
		},
		hold() {
			held = true
			void transact((state) => {
				state.held = true
			}, {}).catch(() => {})
			notify()
		},
		async resume() {
			held = false
			await transact((state) => {
				state.held = false
			}, {})
			await drain()
		},
		retryWrite: (id: string) => decide(id, true),
		discardWrite: (id: string) => decide(id, false),
		async purge() {
			await transact((state) => {
				state.entries = []
				state.failed = []
				state.held = false
			})
			held = false
			uncertain.clear()
			for (const item of items.values()) finish(item, { error: new Error('Writes purged') })
		},
		async close() {
			closed = true
			if (timer) clearTimeout(timer)
			for (const item of items.values()) finish(item, { error: new Error('Collection is closed') })
			await saving
		},
		state(): KitWriteState {
			const rows = new Map<string, KitWriteState['pending'][number]>(
				cached.entries.filter(isDelivery).map((entry) => [
					entry.id,
					{
						...publicWrite(entry),
						status: uncertain.has(entry.id) ? ('uncertain' as const) : entry.delivery,
					},
				]),
			)
			for (const item of items.values())
				if (!rows.has(item.entry.id))
					rows.set(item.entry.id, {
						...publicWrite(item.entry),
						status: item.owner === 'saving' ? 'saving' : 'confirming',
					})
			const value = {
				online: config.online(),
				held: held || cached.held,
				pendingCount: rows.size,
				pending: [...rows.values()],
				failed: cached.failed,
				error,
			}
			const key = JSON.stringify({ ...value, error: undefined })
			if (snapshot && snapshotKey === key && snapshotError === error) return snapshot
			snapshot = value
			snapshotKey = key
			snapshotError = error
			return snapshot
		},
		subscribe(listener: () => void) {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
	}
}
export function decodeArgs(value: string): DefaultFunctionArgs {
	// SAFETY: only Convex mutation args are encoded into outbox argument fields.
	return jsonToConvex(JSON.parse(value)) as DefaultFunctionArgs
}
function isDelivery(entry: SyncQueuedWrite): entry is DeliveryWrite {
	return 'delivery' in entry && 'collectionId' in entry && 'targets' in entry
}
function encode(value: unknown) {
	// SAFETY: the enqueue boundary accepts only Convex mutation arguments.
	return JSON.stringify(convexToJson(value as Value))
}

function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: unknown) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	void promise.catch(() => {})
	return { promise, resolve, reject }
}
