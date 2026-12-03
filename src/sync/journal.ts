import { SyncError } from './errors'
/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters -- The typed public editor erases heterogeneous session collection rows only inside this ownership-checked dispatcher. */
import { convexToJson, type Value } from 'convex/values'
import { acknowledgedWithoutResult } from './answer'
import {
	TransactionScope,
	type Transaction,
	type Collection,
	type VirtualRowProps,
} from '@tanstack/db'

type Key = string | number
export type PredictionMatch = (serverRow: object, predictedRow: object) => boolean
type Target<R extends object> = { readonly id: string; readonly toArray: R[] }
type Item<R> = Omit<R, keyof VirtualRowProps>
export interface SyncOptimisticEditor {
	insert<R extends object>(source: Target<R>, row: Item<R>): void
	patch<R extends object>(source: Target<R>, key: Key, fields: Partial<Item<R>>): void
	remove<R extends object>(source: Target<R>, key: Key): void
}
/** A local row reference, deliberately distinct from a server-issued Convex id. */
export type SyncLocalId = `sync:local:${string}`
export type SyncMutationOptions<Result = unknown> = {
	/** Synchronous presentation changes against collections from this session. */
	optimistic?: (edit: SyncOptimisticEditor) => void
	/** Stable temporary row id for an insert and its queued dependents. */
	onPredictionError?: (error: unknown) => void
	clientKey?: SyncLocalId
	/** Correlates a temporary insert with its server row during confirmation. */
	key?: (result: Result) => Key | undefined
	matches?: PredictionMatch
}
type Handle = {
	ready?(): boolean
	key(row: object): Key
	retain(): () => void
	refresh(): Promise<void>
	accepted(): Promise<void>
}

type Operation = {
	source: object
	kind: 'insert' | 'patch' | 'remove'
	key: Key
	value?: object
	fallback?: object
	index?: number
}
type Work = {
	sequence: number
	targets: Set<object>
	operations: Operation[]
	tx: Transaction<object>
	layered: boolean
	clientKey?: SyncLocalId
	confirmed: boolean
	serverKey?: Key
	insertBases: Map<object, Set<Key>>
	matches?: PredictionMatch
	cancel(error: Error): void
}
/** Session-owned operation journals rebase independent speculative layers over server rows. */
export function optimisticWrites() {
	const scope = new TransactionScope()
	const handles = new Map<object, Handle>()
	const pending = new Set<Work>()
	const suspended = new Set<object>()
	let sequence = 0
	// SAFETY: only registered session collections enter this erased operation dispatcher.
	const collectionOf = (source: object) => source as Collection<object, Key>
	const transaction = () =>
		scope.createTransaction<object>({ autoCommit: false, mutationFn: async () => {} })
	function rollback(work: Work) {
		if (work.tx.state === 'pending') {
			// Each journal is independent. TanStack's default cascading rollback is inappropriate here.
			work.tx.rollback({ isSecondaryRollback: true })
		}
	}
	function apply(op: Operation, replay: boolean) {
		const collection = collectionOf(op.source)
		if (op.kind === 'remove') {
			if (!replay || collection.has(op.key)) collection.delete(op.key)
		} else if (op.kind === 'insert') {
			if (replay && collection.has(op.key)) collection.delete(op.key)
			collection.insert(op.value!)
		} else if (replay && !collection.has(op.key)) {
			// A prior speculative insert may have failed. Keep this proposal until its own server answer.
			collection.insert({ ...op.fallback, ...op.value })
		} else
			collection.update(op.key, (draft) => {
				Object.assign(draft, op.value)
			})
	}
	function rebase(works: Iterable<Work> = pending) {
		// Roll back all local layers before replaying in call order; page edits must not retain old arrays.
		const ordered = [...works].sort((a, b) => a.sequence - b.sequence)
		for (const work of ordered) if (work.layered) rollback(work)
		// Transfer surviving dependents to the authoritative identity before the creator retires.
		// Store the resolved key on each operation so its overlay survives creator cleanup.
		const identities = new Map<Key, Key>()
		for (const creator of pending)
			if (creator.clientKey !== undefined && creator.serverKey !== undefined)
				identities.set(creator.clientKey, creator.serverKey)
		for (const work of ordered)
			for (const op of work.operations) {
				if (op.kind === 'insert' || op.key === work.clientKey) continue
				const key = identities.get(op.key)
				if (key === undefined) continue
				const authoritative = collectionOf(op.source).get(key)
				if (!authoritative) continue
				op.key = key
				op.fallback = { ...authoritative }
			}
		for (const work of ordered) {
			if (!work.layered) continue
			work.tx = transaction()
			work.tx.mutate(() => {
				// Correlate at most one unseen server row per temporary insert. Unrelated
				// authoritative rows must remain visible even if this create never settles.
				if (!work.confirmed)
					for (const [source, baseline] of work.insertBases) {
						if (suspended.has(source)) continue
						const collection = collectionOf(source)
						for (const insert of work.operations.filter(
							(op) => op.source === source && op.kind === 'insert' && op.key === work.clientKey,
						)) {
							const predicted = { ...insert.value }
							for (const op of work.operations)
								if (op.source === source && op.key === insert.key && op.kind === 'patch')
									Object.assign(predicted, op.value)
							for (const row of collection.toArray) {
								const key = handles.get(source)!.key(row)
								if (
									baseline.has(key) ||
									[...pending].some((item) =>
										item.operations.some(
											(op) => op.source === source && op.kind === 'insert' && op.key === key,
										),
									)
								)
									continue
								if (
									work.matches
										? work.matches(row, predicted)
										: matchesPrediction(row, predicted, insert.key)
								) {
									collection.delete(key)
									break
								}
							}
						}
					}
				for (const op of work.operations) {
					if (suspended.has(op.source)) continue
					if (
						// The authoritative row replaces this write's entire temporary-row effect.
						op.key === work.clientKey &&
						work.serverKey !== undefined &&
						collectionOf(op.source).has(work.serverKey)
					)
						continue
					apply(op, true)
				}
			})
		}
	}
	function component(initial: Iterable<object>) {
		const sources = new Set(initial),
			works = new Set<Work>()
		let changed = true
		while (changed) {
			changed = false
			for (const work of pending) {
				if (
					!work.layered ||
					works.has(work) ||
					![...sources].some((source) => work.targets.has(source))
				)
					continue
				works.add(work)
				for (const source of work.targets)
					if (!sources.has(source)) {
						sources.add(source)
						changed = true
					}
			}
		}
		return { sources, works }
	}

	function batch<T>(sources: Iterable<object>, action: () => T): T {
		// Pinned TanStack publication deferral keeps rollback/replay one observable source change.
		const deferrals = [...new Set(sources)].map((source) =>
			collectionOf(source)._deferPublication(),
		)
		try {
			return action()
		} finally {
			for (const deferred of deferrals) deferred.publish()
		}
	}
	const targets = () => [...new Set([...pending].flatMap((work) => [...work.targets]))]
	function retire(work: Work) {
		if (!work.layered) return
		const affected = component(work.targets)
		batch(affected.sources, () => {
			work.layered = false
			rollback(work)
			rebase(affected.works)
		})
	}
	const confirmedRetirements = new Set<Work>()
	let retirements: Promise<void> | undefined
	function retireConfirmed(work: Work): Promise<void> {
		confirmedRetirements.add(work)
		return (retirements ??= Promise.resolve()
			.then(() => {
				const affected = component([...confirmedRetirements].flatMap((item) => [...item.targets]))
				batch(affected.sources, () => {
					for (const item of confirmedRetirements) {
						if (!item.layered) continue
						item.layered = false
						rollback(item)
					}
					confirmedRetirements.clear()
					rebase(affected.works)
				})
			})
			.finally(() => {
				retirements = undefined
			}))
	}

	return {
		isSuspended: (source: object) => suspended.has(source),
		register(source: object, handle: Handle) {
			// Collections and journals belong to this session, even when their storage identities match a peer.
			collectionOf(source)._setTransactionScope(scope)
			handles.set(source, handle)
		},
		release(source: object) {
			if ([...pending].some((work) => work.targets.has(source)))
				throw new SyncError('Cannot release a collection with pending optimistic writes')
			handles.delete(source)
		},
		reset<T>(source: object, action: () => T): T {
			suspended.add(source)
			const affected = component([source])
			return batch([...affected.sources, source], () => {
				for (const work of affected.works) rollback(work)
				const result = action()
				rebase(affected.works)
				return result
			})
		},
		publish<T>(source: object, action: () => T): T {
			suspended.delete(source)
			if (!pending.size) return action()
			return batch([...targets(), source], () => {
				const result = action()
				const affected = component([source])
				rebase(affected.works)
				return result
			})
		},
		cancel(source: object | undefined, error: Error) {
			const affected = component(source ? [source] : targets())
			const cancelled = [...pending].filter((work) => !source || work.targets.has(source))
			// A stopped source must not be restarted by replay while other layers retire.
			if (source) suspended.add(source)
			else for (const target of affected.sources) suspended.add(target)
			batch(affected.sources, () => {
				// Remove every doomed layer before replaying surviving cross-source work.
				for (const work of cancelled) {
					rollback(work)
					work.layered = false
				}
				for (const work of cancelled) work.cancel(error)
				rebase(affected.works)
			})
		},
		async run<Result>(
			invoke: () => Promise<Result | typeof acknowledgedWithoutResult>,
			options: SyncMutationOptions<Result> = {},

			retryRefresh?: (error: unknown) => Promise<void>,
		): Promise<Result | typeof acknowledgedWithoutResult> {
			const releases: (() => void)[] = []
			let failure: Error | undefined
			let reject!: (error: Error) => void
			const cancelled = new Promise<never>((_, no) => {
				reject = no
			})
			void cancelled.catch(() => {})
			const work: Work = {
				sequence: sequence++,
				targets: new Set(),
				operations: [],
				tx: transaction(),
				layered: true,
				clientKey: options.clientKey,
				confirmed: false,
				insertBases: new Map(),
				matches: options.matches,
				cancel(error) {
					if (failure) return
					failure = error
					retire(work)
					reject(error)
				},
			}
			pending.add(work)
			let editing = false
			function edit(
				source: object,
				kind: Operation['kind'],
				key: Key | undefined,
				value?: object,
				index?: number,
			) {
				if (!editing)
					throw new SyncError('An optimistic editor is usable only during its synchronous effect')
				const handle = handles.get(source)
				if (!handle)
					throw new SyncError(
						'Optimistic writes require a kit collection in the same client, adapter and scope',
					)
				if (suspended.has(source)) return
				if (!work.targets.has(source)) {
					releases.push(handle.retain())
					work.targets.add(source)
				}
				const collection = collectionOf(source)
				if (!collection.isReady() && !handle.ready?.())
					throw new SyncError('Optimistic writes require a ready local source')
				const rowKey = kind === 'insert' ? handle.key(value!) : key!
				if (kind === 'insert' && rowKey === work.clientKey && !work.insertBases.has(source))
					work.insertBases.set(source, new Set(collection.keys()))
				const before = collection.get(rowKey)
				const op: Operation = {
					source,
					kind,
					key: rowKey,
					value: value && structuredClone(value),
					index,
					fallback: before && { ...before },
				}
				apply(op, false)
				work.operations.push(op)
			}
			const editor: SyncOptimisticEditor = {
				// SAFETY: Item<R> always resolves to the query's object row or page item.
				insert: (source, row) => edit(source, 'insert', undefined, row as object),
				patch: (source, key, fields) => edit(source, 'patch', key, fields),
				remove: (source, key) => edit(source, 'remove', key),
			}

			try {
				try {
					work.tx.mutate(() => {
						editing = true
						try {
							const returned: unknown = options.optimistic?.(editor)
							if (returned !== undefined) {
								void Promise.resolve(returned).catch(() => {})
								throw new SyncError('Optimistic effects must be synchronous and return no value')
							}
						} finally {
							editing = false
						}
					})
				} catch (error) {
					retire(work)
					work.operations = []
					if (!options.onPredictionError) throw error
					options.onPredictionError(error)
				}
				const result = await Promise.race([invoke(), cancelled])
				if (result !== acknowledgedWithoutResult) work.serverKey = options.key?.(result)
				work.confirmed = result !== acknowledgedWithoutResult
				// Other unresolved inserts must not defer a row whose identity is now known.
				if (work.serverKey !== undefined)
					for (const item of pending)
						for (const source of work.targets) item.insertBases.get(source)?.add(work.serverKey)
				while (true) {
					try {
						await Promise.race([
							Promise.all(
								[...work.targets]
									.filter((source) => !suspended.has(source))
									.map((source) => handles.get(source)!.refresh()),
							),
							cancelled,
						])
						break
					} catch (error) {
						if (failure || !retryRefresh) throw error
						// Keep the journal and its original issue sequence while confirmation is retried.
						await Promise.race([retryRefresh(error), cancelled])
					}
				}
				if (failure) throw failure
				// The server refresh is authoritative; retire simultaneous confirmations in one rebase.
				await retireConfirmed(work)
				await Promise.race([
					Promise.all([...work.targets].map((source) => handles.get(source)!.accepted())),
					cancelled,
				])
				if (failure) throw failure
				return result
			} finally {
				retire(work)
				pending.delete(work)
				for (const release of releases) release()
			}
		},
	}
}

function matchesPrediction(server: object, predicted: object, temporaryKey: Key): boolean {
	const fields = new Map(Object.entries(server))
	return Object.entries(predicted).every(([field, value]) => {
		if (value === temporaryKey) return true
		// SAFETY: predicted and server fields are Convex query values; undefined denotes a missing field.
		const encode = (item: Value | undefined) =>
			item === undefined ? undefined : JSON.stringify(convexToJson(item))
		return encode(value) === encode(fields.get(field))
	})
}
