/* oxlint-disable anti-slop/no-object-parameters -- The typed public editor erases heterogeneous session collection rows only inside this ownership-checked dispatcher. */
import { createTransaction, type Collection, type VirtualRowProps } from '@tanstack/db'
import type { SyncPageFrame } from './client'

type Key = string | number
type Target<R extends object> = { readonly id: string; readonly toArray: R[] }
type Item<R> = R extends SyncPageFrame<infer Row> ? Row : Omit<R, keyof VirtualRowProps>
export interface SyncOptimisticEditor {
	insert<R extends object>(source: Target<R>, row: Item<R>): void
	patch<R extends object>(source: Target<R>, key: Key, fields: Partial<Item<R>>): void
	remove<R extends object>(source: Target<R>, key: Key): void
}
export type SyncMutationOptions = {
	/** Synchronous presentation changes against collections from this session. */
	optimistic?: (edit: SyncOptimisticEditor) => void
}
type Handle = {
	kind: string
	key(row: object): Key
	retain(): () => void
	refresh(): Promise<void>
	accepted(): Promise<void>
}
/** Local transactions layer over the authoritative collection; only server results enter sync. */
export function optimisticWrites() {
	const handles = new WeakMap<object, Handle>()
	const pending = new Set<{ targets: Set<object>; cancel(error: Error): void }>()
	function cancel(source: object | undefined, error: Error) {
		for (const work of pending) if (!source || work.targets.has(source)) work.cancel(error)
	}
	return {
		register(source: object, handle: Handle) {
			handles.set(source, handle)
		},
		cancel,
		async run<Result>(
			invoke: () => Promise<Result>,
			options: SyncMutationOptions = {},
		): Promise<Result> {
			const targets = new Set<object>()
			const releases: (() => void)[] = []
			let failure: Error | undefined
			let reject!: (error: Error) => void
			const cancelled = new Promise<never>((_, no) => {
				reject = no
			})
			void cancelled.catch(() => {})
			const tx = createTransaction({ autoCommit: false, mutationFn: async () => {} })
			const work = {
				targets,
				cancel(error: Error) {
					if (failure) return
					failure = error
					if (tx.state === 'pending' || tx.state === 'persisting') tx.rollback()
					reject(error)
				},
			}
			pending.add(work)
			let editing = false
			// The public editor preserves each source's query row type. Runtime ownership is checked here.
			function edit(
				source: object,
				operation: 'insert' | 'patch' | 'remove',
				key: Key | undefined,
				value?: object,
			) {
				if (!editing)
					throw new Error('An optimistic editor is usable only during its synchronous effect')
				const handle = handles.get(source)
				if (!handle)
					throw new Error(
						'Optimistic writes require a one, list or paginated source from this session. Grid writes are unsupported',
					)
				if (!targets.has(source)) {
					releases.push(handle.retain())
					targets.add(source)
				}
				// SAFETY: only registered session collections cross this erased operation dispatch boundary.
				const collection = source as Collection<object, Key>
				if (!collection.isReady()) throw new Error('Optimistic writes require a ready local source')
				if (handle.kind === 'page') {
					const frame = collection.toArray[0]
					if (!frame || !('page' in frame) || !Array.isArray(frame.page))
						throw new Error('Missing local page frame')
					const rows: object[] = frame.page
					const exists = rows.some((row) => handle.key(row) === key)
					if (operation !== 'insert' && !exists)
						throw new Error('Optimistic row is not in the local page')
					collection.update('page', (draft) => {
						if (!('page' in draft)) return
						if (operation === 'insert') {
							if (rows.some((row) => handle.key(row) === handle.key(value!)))
								throw new Error('Duplicate optimistic row key')
							draft.page = [...rows, value!]
						} else
							draft.page =
								operation === 'remove'
									? rows.filter((row) => handle.key(row) !== key)
									: rows.map((row) => (handle.key(row) === key ? { ...row, ...value } : row))
					})
				} else if (operation === 'insert') collection.insert(value!)
				else if (operation === 'remove') collection.delete(key!)
				else
					collection.update(key!, (draft) => {
						Object.assign(draft, value)
					})
			}
			const editor: SyncOptimisticEditor = {
				// SAFETY: Item<R> always resolves to the query's object row or page item.
				insert: (source, row) => edit(source, 'insert', undefined, row as object),
				patch: (source, key, fields) => edit(source, 'patch', key, fields),
				remove: (source, key) => edit(source, 'remove', key),
			}
			try {
				tx.mutate(() => {
					editing = true
					try {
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
				await Promise.race([
					Promise.all([...targets].map((source) => handles.get(source)!.refresh())),
					cancelled,
				])
				if (failure) throw failure
				await tx.commit()
				await Promise.race([
					Promise.all([...targets].map((source) => handles.get(source)!.accepted())),
					cancelled,
				])
				if (failure) throw failure
				return result
			} catch (error) {
				if (tx.state === 'pending' || tx.state === 'persisting') tx.rollback()
				throw error
			} finally {
				pending.delete(work)
				for (const release of releases) release()
			}
		},
	}
}
