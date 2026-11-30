import { jsonToConvex } from 'convex/values'
/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters -- The typed public editor erases heterogeneous session collection rows only inside this ownership-checked dispatcher. */
import {
	TransactionScope,
	type Transaction,
	type Collection,
	type VirtualRowProps,
} from '@tanstack/db'
import type { TableMutationMetadata } from '../querying/write'
import type { Value } from 'convex/values'
import type { DefaultFunctionArgs } from 'convex/server'
import type { SyncPageFrame } from './client'

type Key = string | number
type Target<R extends object> = { readonly id: string; readonly toArray: R[] }
type Item<R> = R extends SyncPageFrame<infer Row> ? Row : Omit<R, keyof VirtualRowProps>
export interface SyncOptimisticEditor {
	insert<R extends object>(source: Target<R>, row: Item<R>): void
	patch<R extends object>(source: Target<R>, key: Key, fields: Partial<Item<R>>): void
	remove<R extends object>(source: Target<R>, key: Key): void
}
/** A local row reference, deliberately distinct from a server-issued Convex id. */
export type SyncLocalId = `sync:local:${string}`
export type SyncMutationOptions = {
	/** Synchronous presentation changes against collections from this session. */
	optimistic?: (edit: SyncOptimisticEditor) => void
	/** Stable temporary row id for an insert and its queued dependents. */
	clientKey?: SyncLocalId
}
type Handle = {
	kind: string
	key(row: object): Key
	retain(): () => void
	refresh(): Promise<void>
	accepted(): Promise<void>
	allows(): boolean
	ready(): boolean
	sameId(a: unknown, b: unknown): boolean
	insertion(candidate: {
		table: string
		row: Record<string, Value>
	}): { row: object; index: number } | undefined
	matches?(row: object): boolean | undefined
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
	cancel(error: Error): void
	reapply?: (sources?: ReadonlySet<object>) => void
	affects?: (source: object) => boolean
}
/** Session-owned operation journals rebase independent speculative layers over server rows. */
export function optimisticWrites() {
	const scope = new TransactionScope()
	const handles = new Map<object, Handle>()
	const pending = new Set<Work>()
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
		const handle = handles.get(op.source)!
		if (handle.kind === 'page') {
			const frame = collection.toArray[0]
			if (!frame || !('page' in frame) || !Array.isArray(frame.page))
				throw new Error('Missing local page frame')
			const rows: object[] = frame.page
			const exists = rows.some((row) => handle.key(row) === op.key)
			if (!replay && op.kind !== 'insert' && !exists)
				throw new Error('Optimistic row is not in the local page')
			if (!replay && op.kind === 'insert' && exists) throw new Error('Duplicate optimistic row key')
			collection.update('page', (draft) => {
				if (!('page' in draft)) return
				if (op.kind === 'remove') draft.page = rows.filter((row) => handle.key(row) !== op.key)
				else if (op.kind === 'insert') {
					const next = rows.filter((row) => handle.key(row) !== op.key)
					next.splice(op.index ?? next.length, 0, op.value!)
					draft.page = next
				} else if (exists)
					draft.page = rows.map((row) =>
						handle.key(row) === op.key ? { ...row, ...op.value } : row,
					)
				else draft.page = [...rows, { ...op.fallback, ...op.value }]
			})
		} else if (op.kind === 'remove') {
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
	function rebase(works: Iterable<Work> = pending, sources?: ReadonlySet<object>) {
		// Roll back all local layers before replaying in call order; page edits must not retain old arrays.
		const ordered = [...works].sort((a, b) => a.sequence - b.sequence)
		for (const work of ordered) if (work.layered) rollback(work)
		for (const work of ordered) {
			if (!work.layered) continue
			work.tx = transaction()
			work.tx.mutate(() => {
				work.reapply?.(sources)
				for (const op of work.operations) apply(op, true)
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
					![...sources].some((source) => work.targets.has(source) || work.affects?.(source))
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
			rebase(affected.works, affected.sources)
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
					rebase(affected.works, affected.sources)
				})
			})
			.finally(() => {
				retirements = undefined
			}))
	}

	return {
		register(source: object, handle: Handle) {
			// Collections and journals belong to this session, even when their storage identities match a peer.
			collectionOf(source)._setTransactionScope(scope)
			handles.set(source, handle)
		},
		publish<T>(source: object, action: () => T): T {
			if (!pending.size) return action()
			return batch([...targets(), source], () => {
				const result = action()
				const affected = component([source])
				rebase(affected.works, affected.sources)
				return result
			})
		},
		cancel(source: object | undefined, error: Error) {
			batch(targets(), () => {
				for (const work of pending) if (!source || work.targets.has(source)) work.cancel(error)
			})
		},
		async run<Result>(
			invoke: () => Promise<Result>,
			options: SyncMutationOptions = {},
			automatic?: {
				definition: TableMutationMetadata
				args: DefaultFunctionArgs
				clientKey?: string
			},
			retryRefresh?: (error: unknown) => Promise<void>,
		): Promise<Result> {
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
				cancel(error) {
					if (failure) return
					failure = error
					retire(work)
					reject(error)
				},
			}
			pending.add(work)
			let editing = false
			let automaticEditing = false
			function edit(
				source: object,
				kind: Operation['kind'],
				key: Key | undefined,
				value?: object,
				index?: number,
			) {
				if (!editing)
					throw new Error('An optimistic editor is usable only during its synchronous effect')
				const handle = handles.get(source)
				if (!handle)
					throw new Error(
						'Optimistic writes require a one, list or paginated source from this session. Grid writes are unsupported',
					)
				if (!work.targets.has(source)) {
					releases.push(handle.retain())
					work.targets.add(source)
				}
				const collection = collectionOf(source)
				if (!automaticEditing && !collection.isReady())
					throw new Error('Optimistic writes require a ready local source')
				const rowKey = kind === 'insert' ? handle.key(value!) : key!
				const frame = collection.toArray[0]
				// SAFETY: the checked page array contains this source's object projection rows.
				const before =
					handle.kind === 'page' && frame && 'page' in frame && Array.isArray(frame.page)
						? (frame.page as object[]).find((row) => handle.key(row) === rowKey)
						: collection.get(rowKey)
				const op: Operation = {
					source,
					kind,
					key: rowKey,
					value: value && structuredClone(value),
					index,
					fallback: before && { ...before },
				}
				apply(op, false)
				if (!automaticEditing) work.operations.push(op)
			}
			const editor: SyncOptimisticEditor = {
				// SAFETY: Item<R> always resolves to the query's object row or page item.
				insert: (source, row) => edit(source, 'insert', undefined, row as object),
				patch: (source, key, fields) => edit(source, 'patch', key, fields),
				remove: (source, key) => edit(source, 'remove', key),
			}
			if (automatic) {
				work.affects = (source) => {
					const handle = handles.get(source)
					if (!handle?.allows() || !handle.ready()) return false
					if (automatic.definition.operation === 'insert') return true
					const local = collectionOf(source),
						frame = local.toArray[0]
					const rows: object[] =
						handle.kind === 'page' && frame && 'page' in frame && Array.isArray(frame.page)
							? frame.page
							: local.toArray
					return rows.some(
						(row) =>
							'_id' in row && handle.sameId(row._id, automatic.args[automatic.definition.idArg]),
					)
				}
				work.reapply = (sources) => {
					automaticEditing = true
					editing = true
					try {
						if (automatic) {
							const { definition, args } = automatic
							const id = args[definition.idArg]
							const fields = Object.fromEntries(
								definition.fields
									.filter((name) => Object.hasOwn(args, name))
									.map((name) => [name, args[name]]),
							)
							if (definition.operation === 'insert' && automatic.clientKey)
								for (const [source, handle] of handles) {
									if (sources && !sources.has(source)) continue
									if (!handle.allows() || !handle.ready()) continue
									const local = collectionOf(source),
										frame = local.toArray[0]
									if (
										frame &&
										'page' in frame &&
										Array.isArray(frame.page) &&
										frame.page.some(
											(row) =>
												row instanceof Object &&
												'_id' in row &&
												handle.sameId(row._id, automatic.clientKey),
										)
									)
										continue
									// SAFETY: declared native args, fixed constraints and queue ids are Convex values.
									// oxlint-disable-next-line anti-slop/no-known-value-widening -- The native replay payload is the runtime boundary for a heterogeneous table row.
									const candidate = {
										...fields,
										...(jsonToConvex(definition.constraints) as Record<string, Value>),
										_id: automatic.clientKey,
										_sync: { pending: true, clientKey: automatic.clientKey },
									} as Record<string, Value>
									const insertion = handle.insertion({ table: definition.table, row: candidate })
									if (insertion) edit(source, 'insert', undefined, insertion.row, insertion.index)
								}
							if (definition.operation !== 'insert')
								for (const [source, handle] of handles) {
									if (sources && !sources.has(source)) continue
									const local = collectionOf(source)
									if (!handle.allows() || !handle.ready()) continue
									const frame = local.toArray[0]
									const rows: object[] =
										handle.kind === 'page' && frame && 'page' in frame && Array.isArray(frame.page)
											? frame.page
											: local.toArray
									for (const row of rows)
										if ('_id' in row && handle.sameId(row._id, id)) {
											if (
												definition.operation === 'remove' ||
												handle.matches?.({ ...row, ...fields }) === false
											)
												edit(source, 'remove', handle.key(row))
											else edit(source, 'patch', handle.key(row), fields)
										}
								}
						}
					} finally {
						automaticEditing = false
						editing = true
					}
				}
			}

			try {
				work.tx.mutate(() => {
					editing = true
					try {
						work.reapply?.()
						const returned: unknown = options.optimistic?.(editor)
						if (returned !== undefined) {
							void Promise.resolve(returned).catch(() => {})
							throw new Error('Optimistic effects must be synchronous and return no value')
						}
					} finally {
						editing = false
					}
				})
				const result = await Promise.race([invoke(), cancelled])
				while (true) {
					try {
						await Promise.race([
							Promise.all([...work.targets].map((source) => handles.get(source)!.refresh())),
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
